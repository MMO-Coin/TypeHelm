import { runOrderedPipeline } from "@typehelm/history/recovery";
import { frameStore } from "./frameStore.js";
import type { DatabaseSync } from "node:sqlite";
import {
  computeMerkleRoot,
  decodeHistoricalRecord,
  HistoryError,
  resolveExpectedCoverage,
  type HistoricalStreamInput,
  type ResolvedCoverage,
} from "@typehelm/history";
import { CoveragePartitions } from "@typehelm/history/coverage";
import {
  computeManifestDigest,
  decodeArchiveCatalog,
  exportReconstructionReceipt,
  importArchiveBundle,
  openPagedManifest,
  openCatalogDirectory,
  createSqliteDirectoryScratch,
  resolveRecordPosition,
  resumeReconstruction,
  verifyManifestPin,
  verifyReconstructionReceipt,
  type ArchiveBundleSource,
  type DirectoryScratch,
  type CoordinatorOptions,
  type GlobalMerkleSource,
  type ReconstructionStore,
} from "@typehelm/history/reconstruction";
import { digest, file, json, requireInput, type ReconstructionConfig } from "./config.js";
import { checkpointState, createReconstructionStore, initializeWorkflow, partitionStore, saveWorkflow } from "./reconstructionState.js";
import { receiptReport, report, writeReceipt } from "./reports.js";
import type { Providers } from "./rpc.js";

function stale(): never {
  throw new HistoryError("STALE_CHECKPOINT", "Reconstruction state or verification settings changed.");
}
function mismatch(): never {
  throw new HistoryError("ARCHIVE_INTEGRITY_MISMATCH", "Bundle differs from trusted configuration.");
}

export async function withScratch<T>(run: (scratch: DirectoryScratch) => Promise<T>) {
  const { DatabaseSync } = await import("node:sqlite");
  const temp = new DatabaseSync(":memory:");
  try {
    temp.exec("PRAGMA temp_store=FILE");
    return await run(createSqliteDirectoryScratch(temp));
  } finally {
    temp.close();
  }
}
export async function catalogFor(source: ArchiveBundleSource, config: ReconstructionConfig, directory = false) {
  const { pins, manifestSha256, compression } = config;
  const bytes = await source.readFile("catalog.json", pins.limits.maxCatalogBytes);
  if (!bytes) throw new HistoryError("MISSING_EVIDENCE", "Missing archive catalog.");
  const catalog = directory
    ? await withScratch((scratch) =>
        openCatalogDirectory(bytes, pins.catalogDigest!, (pin, cap) => source.readFile("indexes/" + pin + ".json", cap), { ...pins, scratch }),
      )
    : await decodeArchiveCatalog(bytes, pins.catalogDigest!, pins);
  const root = catalog.expectedRoot;
  if (
    catalog.manifestDigest !== pins.manifestDigest ||
    root.hash !== pins.expectedRoot.hash ||
    root.treeId !== pins.expectedRoot.treeId ||
    root.leafCount !== pins.expectedRoot.leafCount ||
    root.contextHash !== pins.expectedRoot.contextHash ||
    (manifestSha256 && manifestSha256 !== catalog.manifest.sha256) ||
    (compression && catalog.schemaVersion === 1 && catalog.parts.some((p) => p.compression !== compression))
  )
    mismatch();
  if (compression && catalog.schemaVersion === 2)
    for (let i = 0; i < catalog.partCount; i++) if ((await catalog.part(i)).compression !== compression) mismatch();
  return catalog;
}
export async function bundleCoverage(source: ArchiveBundleSource, config: ReconstructionConfig, abortSignal: AbortSignal, directory = false) {
  const { pins, limits } = config;
  const { manifest } = await catalogFor(source, config, directory);
  const bytes = await source.readFile(manifest.path, manifest.kind === "paged" ? pins.limits.maxCatalogBytes : limits.maxInFlightBytes);
  if (!bytes) throw new HistoryError("MISSING_EVIDENCE", "Missing bundle manifest.");
  let coverage: ResolvedCoverage;
  if (manifest.kind === "paged") {
    const paged = await withScratch((scratch) =>
      openPagedManifest(bytes, manifest.sha256, (id, cap) => source.readFile("indexes/" + id + ".json", cap), {
        scratch,
        limits: pins.limits,
        verificationLimits: limits,
        abortSignal,
      }),
    );
    if (paged.manifestDigest !== pins.manifestDigest) mismatch();
    coverage = paged.coverage;
  } else {
    const snapshot = await verifyManifestPin(bytes, manifest.sha256, limits);
    if ((await computeManifestDigest(snapshot)) !== pins.manifestDigest) mismatch();
    coverage = resolveExpectedCoverage(snapshot, () => true);
  }
  const context = await computeMerkleRoot([], { treeId: pins.expectedRoot.treeId, scope: pins.policy.scope, coverage, limits, abortSignal });
  if (context.contextHash !== pins.expectedRoot.contextHash) mismatch();
  return coverage;
}

interface Command {
  prefetch?: number;
  storage?: 2 | 3;
  directory?: boolean;
  command: string;
  state: string;
  count?: number;
  maxBatches?: number;
  head?: string;
  observer: string;
  output?: string;
  receipt?: string;
}
function checkHead(expected: string | undefined, actual: string) {
  if (expected !== undefined && expected !== actual) stale();
}
export async function reconstructionStatus(path: string, head?: string, storage: 2 | 3 = 2) {
  const { database } = await import("./state.js");
  const db = database(path, false, true, storage);
  try {
    db.exec("BEGIN");
    const { report: saved } = checkpointState(db);
    checkHead(head, saved.operationId);
    return report("reconstruction-status", saved);
  } finally {
    db.close();
  }
}

async function verifyPartitions(
  db: DatabaseSync,
  archive: ReconstructionStore,
  coverage: ResolvedCoverage,
  config: ReconstructionConfig,
  network: Providers,
  initial: ReturnType<typeof checkpointState>,
  partitions: CoordinatorOptions,
  abortSignal: AbortSignal,
  remaining: number,
  prefetch = 1,
) {
  if (coverage.status !== "known") return { work: initial.work, progressDigest: null };
  const { limits, pins } = config;
  const read = { abortSignal };
  const coordinator = await resumeReconstruction(coverage, partitions, initial.accepts, read);
  let work = initial.work;
  try {
    const start = coordinator.getGlobalCoverage();
    if (
      start.retrievedRecords !== BigInt(work.nextOrdinal) ||
      start.readyRecords !== initial.report.readyRecords ||
      start.disputedRecords !== initial.report.disputedRecords
    )
      stale();
    const layout = new CoveragePartitions(coverage, work.partitionCount);
    let ordinal = BigInt(work.nextOrdinal);
    async function* jobs() {
      while (ordinal < pins.expectedRoot.leafCount && remaining-- > 0) {
        let id = -1,
          size = 0,
          slot = -1n;
        const rows = [];
        while (ordinal < pins.expectedRoot.leafCount && rows.length < limits.maxBatchRecords) {
          if (abortSignal.aborted) throw new HistoryError("ABORTED", "Reconstruction interrupted.");
          const bytes = await archive.readFrame(ordinal, limits.maxRecordBytes);
          if (!bytes) stale();
          const { identity } = decodeHistoricalRecord(bytes, limits);
          const position = await resolveRecordPosition(coverage, identity);
          const { partitionId } = layout.locate(position);
          if (rows.length && (partitionId !== id || identity.slot !== slot || size + bytes.length > limits.maxBatchBytes)) break;
          slot = identity.slot;
          id = partitionId;
          rows.push({ record: bytes, position });
          size += bytes.length;
          ordinal++;
        }
        yield { id, rows, slot, end: ordinal };
      }
    }
    let cached: { slot: bigint; read: ReturnType<Providers["observe"]> } | undefined;
    await runOrderedPipeline(jobs(), {
      limits: { ...limits, maxConcurrency: prefetch },
      reservationBytes: Math.floor(limits.maxInFlightBytes / prefetch),
      abortSignal,
      async prepare({ id, slot, rows, end }) {
        if (cached?.slot !== slot) cached = { slot, read: network.observe(slot, false) };
        const observations = await cached.read;
        const batch: HistoricalStreamInput[] = rows.map((row) => ({ ...row, observations }));
        return { id, batch, end };
      },
      async publish({ id, batch, end }) {
        // Only ordered publication mutates evidence, checkpoints or SQLite.
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = await coordinator.processPartition(id, batch, read);
          if (!result.summary || result.results.length !== batch.length || coordinator.getGlobalCoverage().retrievedRecords !== end) stale();
          const after = { ...work, nextOrdinal: String(end) };
          saveWorkflow(db, work, after, result.summary);
          db.exec("COMMIT");
          work = after;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    });
    if (ordinal < pins.expectedRoot.leafCount) return null;
    const progress = await coordinator.commitReconstructionProgress(read);
    return { work, progressDigest: progress.digest };
  } finally {
    coordinator.close();
  }
}

export async function reconstruct(input: Command, source: ArchiveBundleSource, config: ReconstructionConfig, network: Providers, abortSignal: AbortSignal) {
  const { command } = input;
  const create = command === "reconstruct";
  const audit = command === "audit" || command === "qualify";
  const started = performance.now();
  const inspect = audit || command === "export-receipt" || command === "verify-receipt";
  const { pins, budget, policy } = config;
  const root = pins.expectedRoot;
  const coverage = await bundleCoverage(source, config, abortSignal, input.directory);
  const expectedRecords = coverage.status === "known" ? String(coverage.expectedRecords) : null;
  requireInput(expectedRecords !== null || !network.providerSet, "RPC reconstruction requires a known manifest total.");
  const { database } = await import("./state.js");
  const db = database(input.state, create, inspect, input.storage ?? 2);
  try {
    if (!create) db.exec("BEGIN");
    const saved = create ? null : checkpointState(db);
    if (saved && !inspect) db.exec("COMMIT");
    const count = input.count ?? saved?.work.partitionCount ?? 1;
    const binding = digest(
      json([
        "THOB/reconstruction/1",
        pins,
        budget,
        config.compression,
        config.manifestSha256,
        count,
        network.binding,
        network.providerSet?.minIndependentSources,
      ]),
    );
    if (input.storage === 3 && !inspect) db.exec("PRAGMA temp_store=FILE");
    if (create) db.exec("BEGIN IMMEDIATE");
    const chunks = input.storage === 3 ? frameStore(db, input.state, create, config.limits.maxBatchBytes + 20 + 4 * config.limits.maxBatchRecords) : undefined;
    const archive = createReconstructionStore(db, undefined, create, chunks);
    if (create) {
      initializeWorkflow(db, {
        binding,
        rootHash: root.hash,
        leafCount: String(root.leafCount),
        expectedRecords,
        knownMissing: null,
        partitionCount: count,
        nextOrdinal: "0",
        status: null,
        progressDigest: null,
        commitmentDigest: null,
      });
      db.exec("COMMIT");
    }
    const initial = saved ?? checkpointState(db);
    if (
      initial.work.binding !== binding ||
      initial.work.expectedRecords !== expectedRecords ||
      initial.work.rootHash !== root.hash ||
      initial.work.leafCount !== String(root.leafCount) ||
      initial.work.partitionCount !== count
    )
      stale();
    if (!create) checkHead(input.head, initial.report.operationId);
    const partitions: CoordinatorOptions = {
      partitionCount: count,
      policy,
      store: partitionStore(db),
      ...(chunks ? { paged: { store: chunks.pages } } : {}),
      evidenceRef: binding,
      ...(network.providerSet ? { providerSet: network.providerSet } : {}),
    };
    let work = initial.work;
    let progressDigest = work.progressDigest;
    if (inspect) {
      requireInput(work.status, "Finish reconstruction before reading receipts.");
    } else {
      if (chunks) chunks.collect();
      const imported = await importArchiveBundle(source, pins, archive, {
        ...(chunks ? { scratch: createSqliteDirectoryScratch(db) } : {}),
        catalogDirectory: !!input.directory,
        expectedDigest: initial.importDigest,
        ...budget,
        abortSignal,
        ...(input.maxBatches ? { maxBatches: input.maxBatches } : {}),
      });
      if (imported.status === "paused") return report(command, checkpointState(db).report, 4);
      const checked = await verifyPartitions(
        db,
        archive,
        coverage,
        config,
        network,
        initial,
        partitions,
        abortSignal,
        (input.maxBatches ?? Infinity) - imported.committedBatches,
        input.prefetch,
      );
      if (!checked) return report(command, checkpointState(db).report, 4);
      work = checked.work;
      progressDigest = checked.progressDigest;
    }
    const evidence: GlobalMerkleSource = progressDigest ? { coverage, archive, partitions, progressDigest } : { coverage, archive };
    if (audit || command === "verify-receipt") {
      const result = await verifyReconstructionReceipt(file(input.receipt!, pins.limits.maxReceiptBytes), pins, evidence, { abortSignal });
      if (result.receipt.commitmentDigest !== work.commitmentDigest) stale();
      if (audit) {
        const elapsedMs = performance.now() - started;
        const complete =
          result.localSummary.status === "verified" &&
          result.localSummary.readyRecords === root.leafCount &&
          result.localSummary.expectedRecords === root.leafCount;
        return report(
          command,
          {
            status: result.status,
            ...receiptReport(result.receipt),
            integrity: "matched",
            evidenceComplete: complete,
            qualification: command === "qualify" ? (complete ? "verified-dataset" : "blocked") : undefined,
            elapsedReplayMs: elapsedMs,
            recordsPerSecond: (Number(root.leafCount) * 1000) / elapsedMs,
            peakRSS: process.resourceUsage().maxRSS * 1024,
          },
          complete ? 0 : 3,
        );
      }
      return report(command, { status: result.status, ...receiptReport(result.receipt) }, result.localSummary.status === "verified" ? 0 : 3);
    }
    const receipt = await exportReconstructionReceipt(evidence, pins, { observerRef: input.observer, evidenceRef: binding, abortSignal });
    if (work.status && (work.commitmentDigest !== receipt.commitmentDigest || work.status !== receipt.summary.status)) stale();
    if (command === "export-receipt") {
      await writeReceipt(input.output!, receipt);
      return report(command, { status: "exported", ...receiptReport(receipt) });
    }
    if (!work.status)
      saveWorkflow(db, work, {
        ...work,
        progressDigest,
        status: receipt.summary.status,
        commitmentDigest: receipt.commitmentDigest,
        knownMissing: String(receipt.summary.missingRecords),
      });
    return report(command, checkpointState(db).report, receipt.summary.status === "verified" ? 0 : 3);
  } finally {
    db.close();
  }
}
