import type { frameStore } from "./frameStore.js";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { HistoryError } from "@typehelm/history";
import type { ReconstructionStore, ImportWriteResult, PartitionSnapshot } from "@typehelm/history/reconstruction";
import type { CoverageStore, CoverageSlots, RecoverySummary } from "@typehelm/history/recovery";
import { digest, isHash, json } from "./config.js";

const key = (n: bigint) => String(n).padStart(20, "0");
function stale(): never {
  throw new HistoryError("STALE_CHECKPOINT", "Inconsistent archive import state");
}

/** One run per observer database. The caller owns the connection. A synchronous
 * publication callback runs inside the transaction that promotes the frames. */
export function createReconstructionStore(
  db: DatabaseSync,
  onPromote?: () => void,
  initialize = true,
  chunks?: ReturnType<typeof frameStore>,
): ReconstructionStore {
  if (initialize)
    db.exec(`
 CREATE TABLE IF NOT EXISTS reconstruction_runs(id INTEGER PRIMARY KEY CHECK(id=1),root_hash TEXT NOT NULL,context_hash TEXT NOT NULL,catalog_digest TEXT);
 CREATE TABLE IF NOT EXISTS archive_parts(part INTEGER PRIMARY KEY,digest TEXT NOT NULL,codec TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS staged_frames(ordinal TEXT PRIMARY KEY,frame BLOB NOT NULL,checksum TEXT NOT NULL) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS import_checkpoints(id INTEGER PRIMARY KEY CHECK(id=1),generation TEXT NOT NULL,previous_digest TEXT,digest TEXT NOT NULL,operation_id TEXT NOT NULL,
 next_ordinal TEXT NOT NULL,body BLOB NOT NULL,checksum TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS published_snapshots(id INTEGER PRIMARY KEY CHECK(id=1),digest TEXT NOT NULL,root_hash TEXT NOT NULL,leaf_count TEXT NOT NULL,promoted INTEGER NOT NULL);
 `);
  function atomic(write: () => ImportWriteResult) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = write();
      db.exec(result === "conflict" ? "ROLLBACK" : "COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function head() {
    return db.prepare("SELECT generation,digest,operation_id,next_ordinal,checksum FROM import_checkpoints WHERE id=1").get();
  }
  function published() {
    return db.prepare("SELECT digest,root_hash,leaf_count,promoted FROM published_snapshots WHERE id=1").get();
  }
  return {
    load(maxBytes) {
      chunks?.clear();
      const row = db
        .prepare(
          `SELECT CASE WHEN length(body)<=? THEN body END AS body,checksum,digest,generation,previous_digest,operation_id,next_ordinal FROM import_checkpoints WHERE id=1`,
        )
        .get(maxBytes);
      const live = published();
      const run = db.prepare("SELECT root_hash,context_hash,catalog_digest FROM reconstruction_runs WHERE id=1").get();
      if (!row) {
        if (live || run || db.prepare("SELECT 1 FROM staged_frames LIMIT 1").get() || db.prepare("SELECT 1 FROM archive_parts LIMIT 1").get()) stale();
        return null;
      }
      if (!(row.body instanceof Uint8Array) || digest(row.body) !== row.checksum) stale();
      const cp = JSON.parse(Buffer.from(row.body).toString("utf8"));
      const part = db.prepare("SELECT digest,codec FROM archive_parts WHERE part=?").get(cp.archivePart);
      if (
        !run ||
        !part ||
        part.digest !== cp.partDigest ||
        part.codec !== cp.compression ||
        run.root_hash !== cp.rootHash ||
        run.context_hash !== cp.contextHash ||
        run.catalog_digest !== cp.catalogDigest ||
        row.generation !== cp.generation ||
        row.digest !== cp.digest ||
        row.previous_digest !== cp.previousDigest ||
        row.operation_id !== cp.operationId ||
        row.next_ordinal !== cp.nextRecordOrdinal ||
        (live && (live.digest !== row.digest || live.root_hash !== run.root_hash || live.leaf_count !== row.next_ordinal))
      )
        stale();
      return { bytes: row.body, published: !!live };
    },
    readFrame(ordinal, maxBytes) {
      if (chunks) return chunks.read(ordinal, maxBytes);
      const table = published()?.promoted === 1 ? "frames" : "staged_frames";
      const row = db
        .prepare("SELECT CASE WHEN length(frame)<=? THEN frame END AS frame,checksum FROM " + table + " WHERE ordinal=?")
        .get(maxBytes, key(ordinal));
      if (!row) return null;
      if (!(row.frame instanceof Uint8Array) || digest(row.frame) !== row.checksum) stale();
      return row.frame;
    },
    commit({ frames, checkpoint: cp, bytes }) {
      return atomic(() => {
        const current = head();
        const checksum = digest(bytes);
        if (current?.digest === cp.digest) return current.operation_id === cp.operationId && current.checksum === checksum ? "duplicate" : "conflict";
        const start = cp.nextRecordOrdinal - BigInt(frames.length);
        if (
          published() ||
          (current?.digest ?? null) !== cp.previousDigest ||
          BigInt(String(current?.generation ?? 0)) + 1n !== cp.generation ||
          (current?.next_ordinal ?? "0") !== String(start)
        )
          return "conflict";
        if (!current) db.prepare("INSERT INTO reconstruction_runs VALUES(1,?,?,?)").run(cp.rootHash, cp.contextHash, cp.catalogDigest);
        const run = db
          .prepare("SELECT id FROM reconstruction_runs WHERE id=1 AND root_hash=? AND context_hash=? AND catalog_digest IS ?")
          .get(cp.rootHash, cp.contextHash, cp.catalogDigest);
        if (!run) stale();
        db.prepare("INSERT OR IGNORE INTO archive_parts VALUES(?,?,?)").run(cp.archivePart, cp.partDigest, cp.compression);
        if (!db.prepare("SELECT part FROM archive_parts WHERE part=? AND digest=? AND codec=?").get(cp.archivePart, cp.partDigest, cp.compression)) stale();
        if (chunks) chunks.append(start, frames);
        else {
          const insert = db.prepare("INSERT INTO staged_frames VALUES(?,?,?)");
          for (const [i, frame] of frames.entries()) insert.run(key(start + BigInt(i)), frame, digest(frame));
        }
        db.prepare("INSERT OR REPLACE INTO import_checkpoints VALUES(1,?,?,?,?,?,?,?)").run(
          String(cp.generation),
          cp.previousDigest,
          cp.digest,
          cp.operationId,
          String(cp.nextRecordOrdinal),
          bytes,
          checksum,
        );
        return "committed";
      });
    },
    publish(cp, root) {
      return atomic(() => {
        const current = head(),
          live = published();
        if (
          current?.digest !== cp.digest ||
          current.next_ordinal !== String(root.leafCount) ||
          root.hash !== cp.rootHash ||
          root.contextHash !== cp.contextHash
        )
          return "conflict";
        if (live) return live.digest === cp.digest ? "duplicate" : "conflict";
        // The SDK checked each expected ordinal. Never promote extra rows.
        const count = db.prepare("SELECT COUNT(*) AS n FROM staged_frames");
        count.setReadBigInts(true);
        if (chunks) chunks.check(root.leafCount, false);
        else if (count.get()?.n !== root.leafCount) stale();
        if (onPromote) {
          // Both tables have the original v1 frame schema. Swapping names publishes
          // the snapshot without a second full database copy or a long write lock.
          if (db.prepare("SELECT 1 FROM frames LIMIT 1").get()) stale();
          db.exec("ALTER TABLE frames RENAME TO empty_frames; ALTER TABLE staged_frames RENAME TO frames; ALTER TABLE empty_frames RENAME TO staged_frames;");
          onPromote();
        }
        db.prepare("INSERT INTO published_snapshots VALUES(1,?,?,?,?)").run(cp.digest, root.hash, String(root.leafCount), onPromote ? 1 : 0);
        return "committed";
      });
    },
  };
}

export interface Workflow {
  binding: string;
  rootHash: string;
  leafCount: string;
  expectedRecords: string | null;
  knownMissing: string | null;
  partitionCount: number;
  nextOrdinal: string;
  progressDigest: string | null;
  commitmentDigest: string | null;
  status: "verified" | "reconstructed" | "incomplete" | "disputed" | null;
}
interface Part {
  partitionId: number;
  digest: string;
  retrievedRecords: string;
  readyRecords: string;
  disputedRecords: string;
}
export function initializeWorkflow(db: DatabaseSync, work: Workflow) {
  db.exec(`CREATE TABLE workflow(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL,checksum TEXT NOT NULL);
 CREATE TABLE partition_heads(id INTEGER PRIMARY KEY CHECK(id>=0 AND id<10000),body TEXT NOT NULL,checksum TEXT NOT NULL);
 CREATE TABLE coverage_slots(id INTEGER NOT NULL CHECK(id>=0 AND id<10000),slot INTEGER NOT NULL CHECK(slot IN (0,1)),body BLOB NOT NULL,checksum TEXT NOT NULL,PRIMARY KEY(id,slot)) WITHOUT ROWID;`);
  const body = json(work);
  db.prepare("INSERT INTO workflow VALUES(1,?,?)").run(body, digest(body));
}
function unpack<T>(row: Record<string, SQLOutputValue> | undefined): T {
  if (!row || typeof row.body !== "string" || digest(row.body) !== row.checksum) stale();
  try {
    const data = JSON.parse(row.body);
    if (!data || typeof data !== "object" || Array.isArray(data)) stale();
    return data as T;
  } catch {
    return stale();
  }
}
function counter(value: string) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) >= 1n << 64n) stale();
  return BigInt(value);
}
export function checkpointState(db: DatabaseSync) {
  const work: Workflow = unpack(db.prepare("SELECT body,checksum FROM workflow WHERE id=1 AND length(body)<=2048").get());
  if (
    !isHash(work.binding) ||
    !isHash(work.rootHash) ||
    !Number.isInteger(work.partitionCount) ||
    work.partitionCount < 1 ||
    work.partitionCount > 10000 ||
    (work.expectedRecords !== null && counter(work.expectedRecords) < counter(work.leafCount)) ||
    counter(work.nextOrdinal) > counter(work.leafCount) ||
    (work.status !== null && (!["verified", "incomplete", "disputed", "reconstructed"].includes(work.status) || !isHash(work.commitmentDigest))) ||
    (work.status === null && (work.commitmentDigest !== null || work.progressDigest !== null || work.knownMissing !== null)) ||
    (work.progressDigest !== null && !isHash(work.progressDigest))
  )
    stale();
  const parts: Part[] = [];
  let retrieved = 0n,
    ready = 0n,
    disputed = 0n;
  for (const row of db.prepare("SELECT id,CASE WHEN length(body)<=512 THEN body END AS body,checksum FROM partition_heads ORDER BY id").iterate()) {
    const part: Part = unpack(row);
    if (row.id !== part.partitionId || part.partitionId >= work.partitionCount || !isHash(part.digest)) stale();
    const count = counter(part.retrievedRecords),
      passed = counter(part.readyRecords),
      bad = counter(part.disputedRecords);
    if (!count || passed + bad > count) stale();
    retrieved += count;
    ready += passed;
    disputed += bad;
    parts.push({
      partitionId: part.partitionId,
      digest: part.digest,
      retrievedRecords: String(count),
      readyRecords: String(passed),
      disputedRecords: String(bad),
    });
  }
  if (retrieved !== BigInt(work.nextOrdinal)) stale();
  const imported = db.prepare("SELECT next_ordinal,digest FROM import_checkpoints WHERE id=1").get();
  const published = db.prepare("SELECT digest,root_hash,leaf_count,promoted FROM published_snapshots WHERE id=1").get();
  let importDigest: string | null = null;
  if (imported) {
    if (!isHash(imported.digest) || typeof imported.next_ordinal !== "string" || counter(imported.next_ordinal) > BigInt(work.leafCount)) stale();
    importDigest = imported.digest;
  }
  if (
    published &&
    (!imported ||
      published.digest !== imported.digest ||
      imported.next_ordinal !== work.leafCount ||
      published.root_hash !== work.rootHash ||
      published.leaf_count !== work.leafCount ||
      published.promoted !== 0)
  )
    stale();
  if ((retrieved || work.status) && !published) stale();
  if (work.status !== null && work.expectedRecords !== null && (work.nextOrdinal !== work.leafCount || !work.progressDigest)) stale();
  const operationId = digest(json(["THOB/2", work, imported?.digest ?? null, !!published, parts]));
  function accepts(snapshot: PartitionSnapshot) {
    return (
      snapshot.heads.length === parts.length &&
      snapshot.heads.every((h, i) => h.partitionId === parts[i]!.partitionId && h.digest === parts[i]!.digest) &&
      (work.progressDigest === null || snapshot.digest === work.progressDigest)
    );
  }
  const expected = work.expectedRecords === null ? null : BigInt(work.expectedRecords);
  const missing = work.knownMissing === null ? null : counter(work.knownMissing);
  if (work.status) {
    if (missing === null || (expected !== null && missing !== expected - retrieved)) stale();
    if (expected === null && (work.progressDigest !== null || retrieved !== 0n)) stale();
    const finding = disputed ? "disputed" : expected === ready ? "verified" : ready < retrieved ? "incomplete" : "reconstructed";
    if (work.status !== finding) stale();
  }
  const report = {
    status: work.status === null ? "paused" : work.status === "verified" ? "verified" : "blocked",
    phase: work.status ? "finished" : published ? "verification" : "import",
    finding: work.status,
    operationId,
    rootHash: work.rootHash,
    leafCount: work.leafCount,
    importedRecords: imported?.next_ordinal ?? "0",
    archiveIntegrity: published ? "matched" : "pending",
    partitionCount: work.partitionCount,
    partitions: parts.map(({ partitionId, retrievedRecords, readyRecords, disputedRecords }) => ({
      partitionId,
      retrievedRecords,
      readyRecords,
      disputedRecords,
    })),
    expectedRecords: expected,
    retrievedRecords: expected === null && published ? BigInt(work.leafCount) : retrieved,
    readyRecords: ready,
    disputedRecords: disputed,
    missingRecords: expected === null ? missing : expected - retrieved,
    remainingRecords: expected === null ? null : expected - ready,
    commitmentDigest: work.commitmentDigest,
  };
  return { work, report, accepts, importDigest };
}

export function saveWorkflow(
  db: DatabaseSync,
  before: Workflow,
  after: Workflow,
  summary?: Pick<RecoverySummary, "partitionId" | "retrievedRecords" | "readyRecords" | "disputedRecords"> & { checkpoint: { digest: string } | null },
) {
  if (summary) {
    if (!summary.checkpoint) stale();
    const { partitionId, retrievedRecords, readyRecords, disputedRecords } = summary;
    const body = json({ partitionId, digest: summary.checkpoint.digest, retrievedRecords, readyRecords, disputedRecords });
    db.prepare("INSERT OR REPLACE INTO partition_heads VALUES(?,?,?)").run(partitionId, body, digest(body));
  }
  const body = json(after);
  if (db.prepare("UPDATE workflow SET body=?,checksum=? WHERE id=1 AND checksum=?").run(body, digest(body), digest(json(before))).changes !== 1) stale();
}

// The caller wraps a coordinator batch, both checkpoint slots and its progress
// row in one SQLite transaction. A concurrent successor invalidates the write.
export function partitionStore(db: DatabaseSync): CoverageStore {
  const get = db.prepare("SELECT slot,CASE WHEN length(body)<=? THEN body END AS body,checksum FROM coverage_slots WHERE id=?");
  function load(id: number, cap: number): CoverageSlots {
    const slots: [Uint8Array | null, Uint8Array | null] = [null, null];
    for (const row of get.all(cap, id)) {
      if ((row.slot !== 0 && row.slot !== 1) || !(row.body instanceof Uint8Array) || digest(row.body) !== row.checksum) stale();
      slots[row.slot] = row.body;
    }
    return slots;
  }
  return {
    load,
    commit({ partitionId, maxBytes, expected, slot, bytes }) {
      const current = load(partitionId, maxBytes);
      for (const index of [0, 1] as const) {
        const a = current[index],
          b = expected[index];
        if (a === null || b === null ? a !== b : Buffer.compare(a, b) !== 0) return "conflict";
      }
      if (bytes.length > maxBytes) stale();
      db.prepare("INSERT OR REPLACE INTO coverage_slots VALUES(?,?,?,?)").run(partitionId, slot, bytes, digest(bytes));
      return "committed";
    },
  };
}
