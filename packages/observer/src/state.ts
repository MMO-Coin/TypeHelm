import { closeSync, lstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  createSqliteCheckpointStore,
  decodeHistoricalRecord,
  decodeVerificationCheckpoint,
  HistoryError,
  verifyCheckpointedStream,
  verifyHistoricalArchive,
  type VerificationBatch,
  type VerificationCursor,
  type HistoricalSlot,
  type EvidenceConflict,
  type VerificationResult,
  type HistoricalStreamInput,
} from "@typehelm/history";
import { archiveFile, digest, json, ObserverError, requireInput, type Configuration } from "./config.js";
import type { Providers } from "./rpc.js";
import { importHistoricalArchive } from "@typehelm/history/reconstruction";
import { createReconstructionStore } from "./reconstructionState.js";

const partitionId = "observer-v1";
const applicationId = 0x54484f42; // THOB
const key = (index: bigint) => index.toString().padStart(20, "0");
function stale(): never {
  throw new HistoryError("STALE_CHECKPOINT", "Observer state and verification context differ.");
}

export function database(path: string, create: boolean, readOnly = false, version: 1 | 2 | 3 = 1) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    requireInput(create, version === 1 ? "State file does not exist. Start with verify-history." : "State file does not exist. Start with reconstruct.");
    closeSync(openSync(path, "wx", 0o600));
  } else {
    requireInput(stat.isFile(), "Expected a regular observer state file.");
    requireInput(version === 1 || !create, "State already exists. Use resume-reconstruction.");
  }
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000");
    const id = db.prepare("PRAGMA application_id").get()?.application_id;
    if (!stat) {
      db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${version};`);
    } else if (id !== applicationId || db.prepare("PRAGMA user_version").get()?.user_version !== version) stale();
    if (!readOnly) db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

type Totals = ReturnType<typeof counters>;
function counters() {
  return { ready: 0n, blocked: 0n, validSignatures: 0n, invalidSignatures: 0n, verifiedInclusions: 0n, successfulExecutions: 0n, disputed: 0n };
}
function addResult(totals: Totals, { result }: VerificationBatch["results"][number]) {
  totals[result.dependency]++;
  if (result.signature === "valid") totals.validSignatures++;
  if (result.signature === "invalid") totals.invalidSignatures++;
  if (result.inclusion === "verified") totals.verifiedInclusions++;
  if (result.execution === "successful") totals.successfulExecutions++;
  if (result.sourceAgreement === "disputed") totals.disputed++;
}
interface Progress {
  sourceRef: string;
  operationId: string | null;
  nextIndex: string;
  leafCount: string;
  rootHash: string;
  totals: Record<keyof Totals, string>;
  coverage: Configuration["coverageReport"];
  agreement?: Agreement;
}
interface Agreement {
  minIndependentSources: number;
  agreed: string;
  insufficient: string;
  disputed: string;
  conflicts: Partial<Record<EvidenceConflict, string>>;
  providers: { sourceId: string; group: string; available: string; skipped: string; unavailable: string; unknown: string; unreachable: string }[];
}
function agreementFor(providers: Providers): Agreement | undefined {
  if (!providers.providerSet) return undefined;
  return {
    minIndependentSources: providers.providerSet.minIndependentSources,
    agreed: "0",
    insufficient: "0",
    disputed: "0",
    conflicts: {},
    providers: providers.binding.map(([sourceId, group]) => ({
      sourceId: sourceId!,
      group: group!,
      available: "0",
      skipped: "0",
      unavailable: "0",
      unknown: "0",
      unreachable: "0",
    })),
  };
}
function addAgreement(summary: Agreement, result: VerificationResult) {
  const report = result.sourceReport;
  if (!report || report.providers.length !== summary.providers.length || report.minIndependentSources !== summary.minIndependentSources) stale();
  const increment = (count = "0") => String(BigInt(count) + 1n);
  summary[result.sourceAgreement] = increment(summary[result.sourceAgreement]);
  for (const reason of report.conflicts) summary.conflicts[reason] = increment(summary.conflicts[reason]);
  for (const finding of report.providers) {
    const row = summary.providers.find((p) => p.sourceId === finding.sourceId && p.group === finding.group);
    if (!row) stale();
    row[finding.status] = increment(row[finding.status]);
  }
}
function counter(value: string) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value)) stale();
  return BigInt(value);
}
function checkAgreement(report: Agreement, next: bigint, disputed: bigint) {
  const { providers, minIndependentSources, conflicts } = report;
  if (!Array.isArray(providers) || providers.length < 1 || providers.length > 4 || ![2, 3, 4].includes(minIndependentSources)) stale();
  if (counter(report.disputed) !== disputed || counter(report.agreed) + counter(report.insufficient) + disputed !== next) stale();
  const seen = new Set<string>();
  for (const row of providers) {
    if (!row.sourceId || !row.group || seen.has(row.sourceId)) stale();
    seen.add(row.sourceId);
    if (counter(row.available) + counter(row.unreachable) + counter(row.unavailable) + counter(row.unknown) + counter(row.skipped) !== next) stale();
  }
  let reasons = 0n;
  for (const count of Object.values(conflicts)) {
    const n = counter(count);
    if (n > disputed) stale();
    reasons += n;
  }
  if (reasons < disputed) stale();
}
function loadProgress(db: DatabaseSync) {
  const row = db
    .prepare(
      "SELECT CASE WHEN length(progress)<=8192 THEN progress END AS body, CASE WHEN length(checksum)=64 THEN checksum END AS checksum FROM observer WHERE id=1",
    )
    .get();
  if (!row) return null;
  if (typeof row.body !== "string" || digest(row.body) !== row.checksum) stale();
  const saved = JSON.parse(row.body) as Progress;
  const totals = counters();
  for (const name of Object.keys(totals) as (keyof Totals)[]) totals[name] = counter(saved.totals[name]);
  if (String(totals.ready + totals.blocked) !== saved.nextIndex || BigInt(saved.nextIndex) > BigInt(saved.leafCount)) stale();
  if (saved.agreement !== undefined) checkAgreement(saved.agreement, BigInt(saved.nextIndex), totals.disputed);
  return { ...saved, totals };
}
function summary(progress: NonNullable<ReturnType<typeof loadProgress>>) {
  const { nextIndex, leafCount, operationId, rootHash, totals, coverage } = progress;
  // A range with unknown cardinality can coexist with an explicit gap.
  const gap = coverage.status === "incomplete" || BigInt(coverage.missingRecords ?? 0) > 0n;
  const status = nextIndex !== leafCount ? "paused" : totals.blocked > 0n || gap ? "blocked" : "complete";
  return { status, rootHash, leafCount, nextIndex, operationId, totals, coverage, agreement: progress.agreement };
}

export function status(path: string) {
  const db = database(path, false, true);
  try {
    const saved = loadProgress(db);
    if (!saved) stale();
    return summary(saved);
  } finally {
    db.close();
  }
}

// Staging survives a process exit. The original observer and frames tables
// only become visible together after every part and the pinned root pass.
async function stage(db: DatabaseSync, path: string, config: Configuration, sourceRef: string, providers: Providers) {
  const { options, pinned, coverageReport } = config;
  const store = createReconstructionStore(db, () => {
    const initial = {
      sourceRef,
      operationId: null,
      nextIndex: "0",
      leafCount: pinned.leafCount,
      rootHash: pinned.hash,
      totals: counters(),
      coverage: coverageReport,
      agreement: agreementFor(providers),
    };
    const body = json(initial);
    db.prepare("INSERT INTO observer(id,progress,checksum) VALUES(1,?,?)").run(body, digest(body));
  });
  await importHistoricalArchive({ seekable: true, openPart: (_, offset) => archiveFile(path, config, offset) }, pinned, options, store);
}

export interface ScanOptions {
  state: string;
  archive?: string;
  maxBatches?: number;
  expectedOperationId?: string | null;
}
export async function scan(input: ScanOptions, config: Configuration, providers: Providers, signal: AbortSignal) {
  const { options, policy, pinned, limits } = config;
  const db = database(input.state, input.archive !== undefined);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS observer (id INTEGER PRIMARY KEY CHECK(id=1), progress TEXT NOT NULL, checksum TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS frames (ordinal TEXT PRIMARY KEY, frame BLOB NOT NULL, checksum TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS results (ordinal TEXT PRIMARY KEY, operation_id TEXT NOT NULL, finding TEXT NOT NULL) WITHOUT ROWID;
    `);
    const current = loadProgress(db);
    // Preserve H0.13 replay bytes for scans already in progress. New online
    // scans bind the full provider report and threshold into every checkpoint.
    const legacy = !!current && !current.agreement;
    if (legacy && providers.providerSet && providers.providerSet.minIndependentSources !== 2) stale();
    const providerSet = legacy ? undefined : providers.providerSet;
    const sourceRef = digest(
      json([
        partitionId,
        pinned,
        providers.binding,
        limits.maxBatchRecords,
        limits.maxBatchBytes,
        ...(providerSet ? ["sources/1", providerSet.minIndependentSources] : []),
      ]),
    );
    if (current && (current.sourceRef !== sourceRef || current.rootHash !== pinned.hash || current.leafCount !== String(pinned.leafCount))) stale();
    if (input.expectedOperationId !== undefined && input.expectedOperationId !== (current?.operationId ?? null)) stale();
    if (!current) {
      if (!input.archive) throw new ObserverError("MISSING_ARCHIVE", "No verified snapshot. Run verify-history with the archive.");
      await stage(db, input.archive, config, sourceRef, providers);
    } else if (input.archive) {
      await verifyHistoricalArchive(archiveFile(input.archive, config), pinned, options);
    }
    const progress = loadProgress(db);
    if (!progress || progress.sourceRef !== sourceRef) stale();
    const save = db.prepare("INSERT INTO results(ordinal,operation_id,finding) VALUES(?,?,?)");
    const update = db.prepare("UPDATE observer SET progress=?,checksum=? WHERE id=1");
    const store = createSqliteCheckpointStore(db, (batch, cursor) => {
      if (
        cursor.nextIndex > pinned.leafCount ||
        cursor.previousOperationId !== progress.operationId ||
        (cursor.nextIndex === pinned.leafCount && cursor.merkle?.root.hash !== pinned.hash)
      )
        stale();
      for (const [i, row] of batch.results.entries()) {
        addResult(progress.totals, row);
        if (progress.agreement) addAgreement(progress.agreement, row.result);
        save.run(key(batch.startIndex + BigInt(i)), cursor.operationId, json({ position: row.position ?? null, result: row.result }));
      }
      progress.nextIndex = String(cursor.nextIndex);
      progress.operationId = cursor.operationId;
      const body = json(progress);
      update.run(body, digest(body));
    });
    const get = db.prepare(
      "SELECT CASE WHEN length(frame)<=? THEN frame END AS frame, CASE WHEN length(checksum)=64 THEN checksum END AS checksum FROM frames WHERE ordinal=?",
    );
    const savedIndex = BigInt(progress.nextIndex);
    async function* open(head: VerificationCursor | null): AsyncGenerator<HistoricalStreamInput> {
      if ((head?.nextIndex ?? 0n) !== savedIndex) stale();
      let slot: bigint | undefined,
        observations: readonly HistoricalSlot[] = [];
      for (let i = head?.replayFrom ?? 0n; i < pinned.leafCount; i++) {
        if (signal.aborted) throw new HistoryError("ABORTED", "Observer interrupted");
        const row = get.get(limits.maxRecordBytes, key(i));
        const bytes = row?.frame;
        if (!(bytes instanceof Uint8Array) || digest(bytes) !== row?.checksum) stale();
        const { identity } = decodeHistoricalRecord(bytes, limits);
        if (slot !== identity.slot) {
          slot = identity.slot;
          observations = await providers.observe(slot, legacy);
        }
        yield { record: bytes, observations };
      }
    }
    const stream = verifyCheckpointedStream(open, policy, {
      store,
      partitionId,
      sourceRef,
      limits,
      abortSignal: signal,
      merkleTreeId: pinned.treeId,
      expectedOperationId: progress.operationId,
      ...(providerSet ? { providerSet } : { trustedReaders: providers.trustedReaders }),
      ...(options.coverage ? { coverage: options.coverage } : {}),
    });
    let batches = 0;
    for await (const _ of stream) {
      batches++;
      if (batches === input.maxBatches) break;
    }
    const end = loadProgress(db);
    if (!end) stale();
    const bytes = await store.load(partitionId, limits.maxCheckpointBytes);
    const head = bytes ? await decodeVerificationCheckpoint(bytes, limits) : null;
    if ((head?.operationId ?? null) !== end.operationId || (head?.nextIndex ?? 0n) !== BigInt(end.nextIndex)) stale();
    if (end.nextIndex === end.leafCount && pinned.leafCount > 0n && head?.merkle?.root.hash !== pinned.hash) stale();
    return { ...summary(end), archiveIntegrity: "matched", committedBatches: batches };
  } finally {
    db.close();
  }
}
