import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it, expect, vi } from "vitest";
import { CoveragePersistence, createMemoryCoverageStore } from "../src/recoveryApi.js";
import { createCoverage, getMissingBitmap, markRetrieved } from "../src/coverage.js";
import { countedWindow, error, manifest as coverageManifest } from "./coverage-fixture.js";
import { cursorFixture, cursorOptions, signaturePolicy, verify } from "./cursor-fixture.js";
import {
  computeMerkleRoot,
  decodeHistoricalArchive,
  encodeHistoricalArchive,
  createMerkleProof,
  verifyMerkleProof,
  createRecordIdentity,
  createVerificationPolicy,
  createSqliteCheckpointStore,
  verifyCheckpointedStream,
  encodeHistoricalRecord,
  decodeVerificationCheckpoint,
  resolveExpectedCoverage,
  validateManifest,
  resolveVerificationLimits,
  type CheckpointOptions,
  type CheckpointStore,
  type VerificationCursor,
  type HistoricalRecord,
  type CommittedVerificationBatch,
} from "../src/index.js";

const hash = (n: number) => "1".repeat(31) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZ"[n]!;

describe("partition checkpoint v1", () => {
  it("round trips the canonical bounded envelope with exact large coordinates", async () => {
    const total = (1n << 64n) - 1n;
    const tracker = createCoverage(countedWindow(total));
    const options = { ...cursorOptions, partitionCount: 10000, partitionId: 9999 };
    const store = createMemoryCoverageStore();
    const db = new CoveragePersistence(tracker, options, store);
    const saved = await (await db.begin(null)).commit();
    const slots = await store.load(9999, 1 << 20);
    const text = Buffer.from(slots[0]!).toString("ascii");
    const raw = JSON.parse(text);
    expect(raw.length).toBe(Buffer.byteLength(JSON.stringify(raw.payload)));
    expect(raw.digest).toBe(createHash("sha256").update(JSON.stringify(raw.payload)).digest("hex"));
    expect(raw.payload.cursor.partitionEndExclusive).toBe(String(total));
    expect(raw.payload.entries).toEqual([]);
    expect(await db.load()).toEqual(saved);
  });

  it("produces byte-identical snapshots independent of retrieval order", async () => {
    const { expected, records } = cursorFixture();
    async function write(order: number[]) {
      const tracker = createCoverage(expected, { policy: signaturePolicy });
      for (const i of order) await verify(tracker, records[i]!);
      const store = createMemoryCoverageStore();
      await (await new CoveragePersistence(tracker, cursorOptions, store).begin(null)).commit();
      return store.load(0, 1 << 20);
    }
    expect(await write([0, 4, 1, 4])).toEqual(await write([1, 0, 4]));
  });

  it.each([128, 1200])("rejects an oversized checkpoint before the adapter writes at %i bytes", async (maxCheckpointBytes) => {
    const { records } = cursorFixture(24);
    const known = resolveExpectedCoverage(validateManifest(coverageManifest(records), resolveVerificationLimits({ maxCheckpointBytes })), () => true);
    const tracker = createCoverage(known);
    for (const record of records) await markRetrieved(tracker, record);
    const db = new CoveragePersistence(tracker, cursorOptions, createMemoryCoverageStore());
    await expect(db.begin(null)).rejects.toThrowError(error("LIMIT_EXCEEDED"));
    expect(await db.load()).toBe(null);
  });

  it.each(["batch-read", "verification", "bitmap", "prepared"])(
    "keeps the last consistent cursor and retrieval bitmap on interruption at %s",
    async (stage) => {
      const { tracker, expected, check, records } = cursorFixture();
      const store = createMemoryCoverageStore();
      const db = new CoveragePersistence(tracker, cursorOptions, store);
      await check(0);
      const first = await (await db.begin(null)).commit();
      const before = getMissingBitmap(tracker, 0n).toBytes();
      if (stage === "batch-read") await markRetrieved(tracker, records[1]!);
      else if (stage === "verification") await check(3);
      else if (stage === "bitmap") getMissingBitmap(tracker, 0n).removeRange(0, 4);
      else {
        await check(1);
        (await db.begin(first)).abort();
      }
      const restarted = createCoverage(expected, { policy: signaturePolicy });
      const restored = await new CoveragePersistence(restarted, cursorOptions, store).recover((head) => head.digest === first.digest);
      expect(restored).toEqual(first);
      expect(getMissingBitmap(restarted, 0n).toBytes()).toEqual(before);
    },
  );
});
const scope = {
  genesisHash: hash(1),
  programId: hash(2),
  commitment: "finalized",
  startSlot: 9n,
  endSlotExclusive: 11n,
  orderingVersion: 1,
  filterVersion: 1,
} as const;
const policy = createVerificationPolicy(scope);
const settings = { partitionId: "partition-1", sourceRef: "fixture-1", limits: { maxBatchRecords: 2 } };
const fail = (code = "STALE_CHECKPOINT") => expect.objectContaining({ name: "HistoryError", code });
const rows: HistoricalRecord[] = Array.from({ length: 7 }, (_, i) => ({
  schemaVersion: 1,
  identity: createRecordIdentity({
    ...scope,
    slot: 10n,
    blockHash: hash(10),
    transactionIndex: i,
    transactionId: { transactionVersion: 2, scheme: "future", bytes: Uint8Array.of(i, 255) },
    instructionPath: [],
  }),
  transactionBytes: Uint8Array.of(130, i),
  executionMetadataBytes: Uint8Array.of(7),
}));

function open(head: VerificationCursor | null) {
  return rows.slice(Number(head?.replayFrom ?? 0n));
}
async function collect(iter: AsyncIterable<CommittedVerificationBatch>) {
  const results: CommittedVerificationBatch[] = [];
  for await (const item of iter) results.push(item);
  return results;
}
function memory() {
  let head: Uint8Array | null = null;
  const writes: string[] = [];
  const store: CheckpointStore = {
    load() {
      return head;
    },
    commit({ expected, checkpoint, cursor }) {
      expect(expected).toEqual(head);
      writes.push(cursor.operationId);
      head = checkpoint;
      return "committed";
    },
  };
  return { store, writes, bytes: () => head! };
}
function manifest(ref: string) {
  const missing = 2n ** 53n + 7n;
  return resolveExpectedCoverage(
    validateManifest({
      schemaVersion: 1,
      scope,
      manifestRef: "pinned",
      expectedRecords: missing + 7n,
      ranges: [
        {
          startSlot: 9n,
          endSlotExclusive: 10n,
          status: "missing",
          evidenceRef: ref,
          blocks: [{ slot: 9n, parentSlot: 8n, blockHash: hash(9), previousBlockhash: hash(8), expectedRecords: missing }],
        },
        {
          startSlot: 10n,
          endSlotExclusive: 11n,
          status: "available",
          evidenceRef: "block-10",
          blocks: [
            { slot: 10n, parentSlot: 9n, blockHash: hash(10), previousBlockhash: hash(9), expectedRecords: 7n, identities: rows.map((r) => r.identity) },
          ],
        },
      ],
    }),
    () => true,
  );
}

describe("checkpointed verification", () => {
  it("restores the exact sparse tree across restarts without appending replayed leaves", async () => {
    const mem = memory(),
      coverage = manifest("a");
    const tree = { treeId: "history", scope, coverage };
    const options = { ...settings, merkleTreeId: tree.treeId, coverage, store: mem.store, limits: { maxBatchRecords: 3 } };
    const ids: string[] = [];
    for (const n of [3, 6, 7]) {
      const scan = verifyCheckpointedStream(open, policy, options);
      const batch = (await scan.next()).value as CommittedVerificationBatch;
      await scan.return!();
      const saved = await decodeVerificationCheckpoint(mem.bytes());
      expect(saved).toEqual(batch.cursor);
      ids.push(saved.operationId);
      expect(saved.merkle!.root).toEqual(await computeMerkleRoot(rows.slice(0, n), tree));
      expect(saved.merkle!.frontier).toHaveLength(n === 7 ? 3 : 2);
      expect(Object.isFrozen(saved.merkle!.frontier)).toBe(true);
    }
    expect(await collect(verifyCheckpointedStream(open, policy, options))).toEqual([]);
    expect(mem.writes).toEqual(ids);
    const uninterrupted = memory();
    await collect(verifyCheckpointedStream(open, policy, { ...options, store: uninterrupted.store }));
    expect(uninterrupted.writes).toEqual(ids);
    const other = await collect(verifyCheckpointedStream(open, policy, { ...options, limits: { maxBatchRecords: 5 }, store: memory().store }));
    const root = other.at(-1)!.cursor.merkle!.root;
    expect(root).toEqual(await computeMerkleRoot(rows, tree));
    const durable = await decodeVerificationCheckpoint(mem.bytes());
    const archive = await decodeHistoricalArchive(encodeHistoricalArchive(rows, tree), durable.merkle!.root, tree);
    expect(archive.records).toEqual(rows);
    expect(archive.root).toEqual(root);
    const proof = await createMerkleProof(rows, 6n, tree);
    expect(await verifyMerkleProof(rows[6]!, proof, root, tree)).toBe(true);
    expect(await verifyMerkleProof(rows[6]!, proof, root, { ...tree, coverage: manifest("b") })).toBe(false);
    expect(await verifyMerkleProof(rows[6]!, proof, root, { treeId: tree.treeId, scope })).toBe(false);
    const changed = { ...rows[6]!, executionMetadataBytes: Uint8Array.of(42) };
    await expect(verifyCheckpointedStream(() => [changed], policy, options).next()).rejects.toThrowError(fail());
  });

  it("rechecks identity limits when a cached manifest is reused under stricter settings", async () => {
    const tree = { treeId: "limits", scope, coverage: manifest("a") };
    const empty = await computeMerkleRoot([], tree);
    expect(empty.leafCount).toBe(0n);
    await expect(computeMerkleRoot([], { ...tree, limits: { maxIdentifierBytes: 1 } })).rejects.toThrowError(fail("LIMIT_EXCEEDED"));
    await expect(computeMerkleRoot([], { ...tree, limits: { maxIdentifierBytes: 2, maxRecordBytes: 80 } })).rejects.toThrowError(fail("LIMIT_EXCEEDED"));
    expect(await computeMerkleRoot([], tree)).toEqual(empty);
  });

  it("keeps plain checkpoints separate and rejects a changed tree before opening input", async () => {
    const mem = memory(),
      plain = memory(),
      resume = vi.fn(open);
    const options = { ...settings, store: mem.store, merkleTreeId: "history" };
    await collect(verifyCheckpointedStream(open, policy, options));
    await collect(verifyCheckpointedStream(open, policy, { ...settings, store: plain.store }));
    expect(Buffer.from(mem.bytes()).subarray(0, 6).toString()).toBe("THCP2.");
    expect(Buffer.from(plain.bytes()).subarray(0, 6).toString()).toBe("THCP1.");
    expect((await decodeVerificationCheckpoint(plain.bytes())).merkle).toBeUndefined();
    for (const change of [
      { ...options, merkleTreeId: "other" },
      { ...settings, store: mem.store },
      { ...options, store: plain.store },
    ]) {
      await expect(verifyCheckpointedStream(resume, policy, change).next()).rejects.toThrowError(fail());
    }
    expect(resume.mock.calls).toHaveLength(0);
    const fresh = memory();
    await expect(
      verifyCheckpointedStream(open, policy, {
        ...options,
        store: fresh.store,
        limits: { ...settings.limits, maxCheckpointBytes: plain.bytes().length },
      }).next(),
    ).rejects.toThrowError(fail("LIMIT_EXCEEDED"));
    expect(fresh.writes).toHaveLength(0);
  });

  it("checks frontier shape and root even when the envelope checksum matches", async () => {
    const mem = memory();
    await collect(verifyCheckpointedStream(open, policy, { ...settings, store: mem.store, merkleTreeId: "history" }));
    const fields = JSON.parse(Buffer.from(mem.bytes()).subarray(71).toString());
    const [treeId, context, hash, peaks] = fields[11];
    for (const frontier of [
      [],
      peaks.slice(1),
      [...peaks].reverse(),
      [...peaks, "0".repeat(64)],
      ["invalid", ...peaks.slice(1)],
      ["0".repeat(64), ...peaks.slice(1)],
    ]) {
      const body = JSON.stringify([...fields.slice(0, 11), [treeId, context, hash, frontier]]);
      const checksum = createHash("sha256")
        .update("THCP2." + body)
        .digest("hex");
      await expect(decodeVerificationCheckpoint(Buffer.from("THCP2." + checksum + "." + body))).rejects.toThrowError(fail());
    }
  });

  it("resumes a sparse manifest with exact global ordinals and stable operation IDs", async () => {
    const mem = memory();
    const options = { ...settings, coverage: manifest("a"), store: mem.store };
    const initial = verifyCheckpointedStream(open, policy, options);
    const first = (await initial.next()).value as CommittedVerificationBatch;
    const second = (await initial.next()).value as CommittedVerificationBatch;
    await initial.return!();
    const head = await decodeVerificationCheckpoint(mem.bytes());
    expect(head).toEqual(second.cursor);
    expect(head).toMatchObject({
      batchIndex: 1n,
      replayFrom: 2n,
      nextIndex: 4n,
      previousOperationId: first.cursor.operationId,
      lastPosition: { manifestRef: "pinned", position: 2n ** 53n + 10n },
    });
    expect(Object.isFrozen(head.lastIdentity)).toBe(true);
    const resume = vi.fn(open);
    const tail = await collect(
      verifyCheckpointedStream(resume, policy, { ...options, expectedOperationId: head.operationId, limits: { maxBatchRecords: 2, maxConcurrency: 1 } }),
    );
    expect(resume).toHaveBeenCalledWith(head);
    expect(tail.map((t) => [t.batch.batchIndex, t.batch.startIndex, t.batch.endIndexExclusive])).toEqual([
      [2n, 4n, 6n],
      [3n, 6n, 7n],
    ]);
    expect(tail[0]!.cursor.previousOperationId).toBe(second.cursor.operationId);
    expect(await collect(verifyCheckpointedStream(open, policy, options))).toEqual([]);
    const other = memory();
    const baseline = await collect(verifyCheckpointedStream(() => rows.map((row) => encodeHistoricalRecord(row)), policy, { ...options, store: other.store }));
    expect([first, second, ...tail]).toEqual(baseline);
    expect(mem.writes).toEqual(other.writes);
    expect(new Set(mem.writes).size).toBe(4);
  });

  it("keeps a short final batch sealed across a later append", async () => {
    const mem = memory(),
      options = { ...settings, store: mem.store };
    await collect(verifyCheckpointedStream(() => rows.slice(0, 3), policy, options));
    const tail = await collect(verifyCheckpointedStream(open, policy, options));
    expect(tail.map((t) => t.batch.startIndex)).toEqual([3n, 5n]);
    expect(mem.writes.length).toBe(4);
  });
  it("preserves byte-based boundaries with lookahead and repeated restarts", async () => {
    const mem = memory();
    const size = encodeHistoricalRecord(rows[0]!).length;
    const options = { ...settings, store: mem.store, limits: { maxIdentifierBytes: 2, maxRecordBytes: size, maxBatchBytes: size * 2 + 1 } };
    const starts: bigint[] = [];
    for (let i = 0; i < 5; i++) {
      for await (const { batch } of verifyCheckpointedStream(open, policy, options)) {
        starts.push(batch.startIndex);
        break;
      }
    }
    expect(starts).toEqual([0n, 2n, 4n, 6n]);
  });
  it("rejects source, policy, partition, batch or manifest changes before opening input", async () => {
    const mem = memory(),
      options = { ...settings, coverage: manifest("a"), store: mem.store };
    await collect(verifyCheckpointedStream(open, policy, options));
    const source = vi.fn(open);
    for (const change of [
      { partitionId: "other" },
      { sourceRef: "other" },
      { coverage: manifest("reused-reference") },
      { limits: { maxBatchRecords: 3 } },
      { expectedOperationId: null },
      { expectedOperationId: mem.writes[0]! },
    ])
      await expect(verifyCheckpointedStream(source, policy, { ...options, ...change }).next()).rejects.toThrowError(fail());
    await expect(verifyCheckpointedStream(source, { ...policy, requireSignature: false }, options).next()).rejects.toThrowError(fail());
    expect(source.mock.calls.length).toBe(0);
  });
  it("requires a complete exact replay, including metadata and transaction bytes", async () => {
    const mem = memory(),
      options = { ...settings, store: mem.store };
    await collect(verifyCheckpointedStream(() => rows.slice(0, 4), policy, options));
    for (const input of [
      [],
      rows.slice(2, 3),
      rows.slice(4),
      rows,
      [{ ...rows[2]!, executionMetadataBytes: Uint8Array.of(8) }, ...rows.slice(3)],
      [{ ...rows[2]!, transactionBytes: Uint8Array.of(130, 99) }, ...rows.slice(3)],
    ]) {
      await expect(verifyCheckpointedStream(() => input, policy, options).next()).rejects.toThrowError(fail());
    }
    expect(mem.writes.length).toBe(2);
  });
  it("does not skip a duplicate inside the new suffix", async () => {
    const mem = memory(),
      options = { ...settings, store: mem.store };
    await collect(verifyCheckpointedStream(() => rows.slice(0, 2), policy, options));
    await expect(verifyCheckpointedStream(() => [rows[0]!, rows[1]!, rows[1]!], policy, options).next()).rejects.toThrowError(fail("CONFLICTING_EVIDENCE"));
    expect(mem.writes.length).toBe(1);
  });
  it("detects torn, changed, oversized and trailing checkpoint bytes", async () => {
    const mem = memory();
    await collect(verifyCheckpointedStream(open, policy, { ...settings, store: mem.store }));
    const bytes = mem.bytes(),
      changed = bytes.slice();
    changed[changed.length - 6] = changed[changed.length - 6]! ^ 1;
    for (const bad of [new Uint8Array(), changed, bytes.subarray(0, -1), Uint8Array.of(...bytes, 1)]) {
      await expect(decodeVerificationCheckpoint(bad)).rejects.toThrowError(fail());
    }
    const limits = resolveVerificationLimits({ maxCheckpointBytes: bytes.length - 1 });
    await expect(decodeVerificationCheckpoint(bytes, limits)).rejects.toThrowError(fail("LIMIT_EXCEEDED"));
    const fresh = memory();
    await expect(verifyCheckpointedStream(open, policy, { ...settings, store: fresh.store, limits: { maxCheckpointBytes: 30 } }).next()).rejects.toThrowError(
      fail("LIMIT_EXCEEDED"),
    );
    expect(fresh.writes).toEqual([]);
  });
  it("preserves the last completed batch on producer failure", async () => {
    const mem = memory(),
      options = { ...settings, store: mem.store };
    async function* source() {
      yield* rows.slice(0, 3);
      throw Error("offline");
    }
    await expect(collect(verifyCheckpointedStream(source, policy, options))).rejects.toThrowError("offline");
    expect((await decodeVerificationCheckpoint(mem.bytes())).nextIndex).toBe(2n);
    expect((await collect(verifyCheckpointedStream(open, policy, options))).length).toBe(3);
  });
  it("does not write on empty input or cancellation before commit", async () => {
    const mem = memory(),
      options = { ...settings, store: mem.store };
    expect(await collect(verifyCheckpointedStream(() => [], policy, options))).toEqual([]);
    const controller = new AbortController();
    function* cancel() {
      yield rows[0]!;
      controller.abort();
      yield rows[1]!;
    }
    await expect(verifyCheckpointedStream(cancel, policy, { ...options, abortSignal: controller.signal }).next()).rejects.toThrowError(fail("ABORTED"));
    expect(mem.writes).toEqual([]);
  });
});

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
function database() {
  const dir = mkdtempSync(join(tmpdir(), "typehelm-resume-"));
  const path = join(dir, "local.sqlite");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(path);
  cleanup.push(() => db.close());
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE results (id TEXT PRIMARY KEY, first_record TEXT NOT NULL)");
  const write = db.prepare("INSERT INTO results VALUES (?,?)");
  const store = createSqliteCheckpointStore(db, (batch, cursor) => {
    write.run(cursor.operationId, batch.startIndex.toString());
  });
  const saved = () =>
    db
      .prepare("SELECT first_record FROM results ORDER BY rowid")
      .all()
      .map((row) => row.first_record);
  return { store, db, path, saved };
}

describe("SQLite durability", () => {
  it("recovers after the store commits and the caller loses the acknowledgement", async () => {
    const { store, saved } = database();
    const lost: CheckpointStore = {
      load: store.load,
      async commit(change) {
        await store.commit(change);
        throw Error("no acknowledgement");
      },
    };
    await expect(verifyCheckpointedStream(open, policy, { ...settings, store: lost }).next()).rejects.toThrowError("no acknowledgement");
    const tail = await collect(verifyCheckpointedStream(open, policy, { ...settings, store }));
    expect(tail.map((t) => t.batch.startIndex)).toEqual([2n, 4n, 6n]);
    expect(saved()).toEqual(["0", "2", "4", "6"]);
  });
  it("rolls back both the cursor and result writes on a sink exception", async () => {
    const { store, db, saved } = database();
    const failStore = createSqliteCheckpointStore(db, () => {
      db.exec("INSERT INTO results VALUES ('incomplete','0')");
      throw Error("interrupted");
    });
    await expect(verifyCheckpointedStream(open, policy, { ...settings, store: failStore }).next()).rejects.toThrowError("interrupted");
    expect(saved()).toEqual([]);
    expect(await store.load(settings.partitionId, 65536)).toBeNull();
    await collect(verifyCheckpointedStream(open, policy, { ...settings, store }));
    expect(saved()).toEqual(["0", "2", "4", "6"]);
  });
  it("refuses weaker synchronization and caps stored blobs before reading", async () => {
    const { store, db } = database();
    await collect(verifyCheckpointedStream(open, policy, { ...settings, store }));
    expect(() => store.load(settings.partitionId, 1)).toThrowError(fail("LIMIT_EXCEEDED"));
    db.exec("PRAGMA synchronous=NORMAL");
    expect(() => createSqliteCheckpointStore(db, () => undefined)).toThrowError(fail("INVALID_CHECKPOINT_STORE"));
  });
  it("deduplicates concurrent identical commits and rejects a divergent writer", async () => {
    const { store, saved } = database();
    const a = verifyCheckpointedStream(() => rows.slice(0, 2), policy, { ...settings, store });
    const b = verifyCheckpointedStream(() => rows.slice(0, 2), policy, { ...settings, store });
    const notifications = await Promise.all([collect(a), collect(b)]);
    expect(notifications.flat()).toHaveLength(1);
    expect(saved()).toEqual(["0"]);
    await collect(verifyCheckpointedStream(open, policy, { ...settings, store }));
    expect(saved()).toEqual(["0", "2", "4", "6"]);
    const staleStore: CheckpointStore = { load: () => null, commit: store.commit };
    await expect(verifyCheckpointedStream(open, policy, { ...settings, store: staleStore }).next()).rejects.toThrowError(fail());
    expect(saved()).toHaveLength(4);
  });
  it.each(["during", "before", "after", "merkle-after"])("recovers when a separate process exits %s commit", async (scenario) => {
    const stage = scenario === "merkle-after" ? "after" : scenario;
    const config = scenario === "merkle-after" ? { ...settings, merkleTreeId: "history" } : settings;
    const { store, path, saved } = database();
    const frames = rows.slice(0, 2).map((r) => Buffer.from(encodeHistoricalRecord(r)).toString("hex"));
    const script = `
      import {DatabaseSync} from "node:sqlite";
      import {createVerificationPolicy,createSqliteCheckpointStore,verifyCheckpointedStream} from "${new URL("../dist/index.js", import.meta.url).href}";
      const db=new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA synchronous=FULL");
      const database={
        prepare: statement=>db.prepare(statement),
        exec: sql=>{
          if(sql==="COMMIT" && process.argv[2]==="before") process.exit(71);
          db.exec(sql);
          if(sql==="COMMIT" && process.argv[2]==="after") process.exit(73);
        }
      };
      const store=createSqliteCheckpointStore(database,(batch,cursor)=>{
        db.prepare("INSERT INTO results VALUES (?,?)").run(cursor.operationId,String(batch.startIndex));
        if(process.argv[2]==="during") process.exit(72);
      });
      const scope={...${JSON.stringify({ ...scope, startSlot: 0, endSlotExclusive: 0 })},startSlot:9n,endSlotExclusive:11n};
      const frames=${JSON.stringify(frames)}.map(s=>Buffer.from(s,"hex"));
      await verifyCheckpointedStream(()=>frames,createVerificationPolicy(scope),{...${JSON.stringify(config)},store}).next();
      process.exit(1);
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, path, stage], { encoding: "utf8", timeout: 15000 });
    expect(child.status, child.stderr).toBe(stage === "during" ? 72 : stage === "before" ? 71 : 73);
    expect(saved()).toEqual(stage === "after" ? ["0"] : []);
    expect((await store.load(settings.partitionId, 65536)) !== null).toBe(stage === "after");
    const options: CheckpointOptions = { ...config, store };
    const tail = await collect(verifyCheckpointedStream(open, policy, options));
    if (options.merkleTreeId) expect(tail.at(-1)!.cursor.merkle!.root).toEqual(await computeMerkleRoot(rows, { scope, treeId: options.merkleTreeId }));
    expect(saved()).toEqual(["0", "2", "4", "6"]);
  });
});
