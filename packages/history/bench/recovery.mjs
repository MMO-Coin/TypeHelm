import assert from "node:assert/strict";
import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import {
  createRecordIdentity,
  createVerificationPolicy,
  createSqliteCheckpointStore,
  verifyCheckpointedStream,
  resolveVerificationLimits,
  encodeHistoricalArchive,
  reconstructHistoricalArchive,
} from "../dist/index.js";
import { integer, meter, scope, hash } from "./measure.mjs";

const count = integer(process.argv[2] ?? "4097", 1000000);
assert(count >= 257, "Recovery needs at least three batches");
const metrics = meter("recovery");
const limits = resolveVerificationLimits({
  maxIdentifierBytes: 64,
  maxRecordBytes: 1024,
  maxBatchBytes: 131072,
  maxBatchRecords: 128,
  maxCheckpointBytes: 16384,
  maxInFlightBytes: 262144,
});
const options = { treeId: "recovery", scope, limits, compression: "prefix-rle" };
const policy = createVerificationPolicy(scope);
const partitionId = "test";
const directory = mkdtempSync(join(tmpdir(), "typehelm-bench-"));
const file = join(directory, "state.sqlite"),
  archive = join(directory, "data.thar");
let firstBatchMs,
  restartMs,
  maxCheckpointBytes = 0,
  maxDbBytes = 0,
  frameBytes = 0,
  committed = 0,
  reads = 0,
  root;
const diskSize = () => ["", "-wal", "-shm"].reduce((sum, suffix) => sum + (statSync(file + suffix, { throwIfNoEntry: false })?.size ?? 0), 0);

// Opaque future-version rows must stay blocked while their original
// payload and identity remain recoverable. This mode does no signing.
function* rows(start = 0) {
  for (let i = start; i < count; i++) {
    const data = Buffer.alloc(256, i % 251);
    data.writeUInt32LE(i);
    const slot = 1 + Math.floor(i / 128);
    yield {
      schemaVersion: 1,
      identity: createRecordIdentity({
        ...scope,
        slot: BigInt(slot),
        blockHash: hash(slot + 10),
        transactionIndex: i % 128,
        transactionId: { transactionVersion: 2, scheme: "opaque", bytes: data.subarray(0, 4) },
        instructionPath: [],
      }),
      transactionBytes: data,
    };
  }
}

async function run(pause) {
  const start = performance.now();
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS batches (first_row INTEGER PRIMARY KEY, size INTEGER NOT NULL, operation TEXT UNIQUE NOT NULL)",
    );
    const write = db.prepare("INSERT INTO batches VALUES(?,?,?)");
    const store = createSqliteCheckpointStore(db, (batch, cursor) => {
      write.run(batch.startIndex, batch.results.length, cursor.operationId);
    });
    function* open(head) {
      for (const row of rows(Number(head?.replayFrom ?? 0n))) {
        reads++;
        yield row;
      }
    }
    const stream = verifyCheckpointedStream(open, policy, { partitionId, sourceRef: "fixture-" + count, merkleTreeId: options.treeId, limits, store });
    for await (const { batch, cursor } of stream) {
      if (pause) firstBatchMs ??= Math.round(performance.now() - start);
      else restartMs ??= Math.round(performance.now() - start);
      assert.equal(batch.startIndex, BigInt(committed));
      for (const { result } of batch.results) assert.equal(result.dependency, "blocked");
      committed += batch.results.length;
      frameBytes += batch.byteLength;
      root = cursor.merkle.root;
      const bytes = store.load(partitionId, limits.maxCheckpointBytes);
      maxCheckpointBytes = Math.max(maxCheckpointBytes, bytes.length);
      maxDbBytes = Math.max(maxDbBytes, diskSize());
      metrics.sample();
      if (pause && committed >= count / 2) break;
    }
    assert.equal(db.prepare("SELECT sum(size) AS n FROM batches").get().n, committed);
  } finally {
    db.close();
  }
}

try {
  const started = performance.now();
  await run(true);
  const interruptedAt = committed;
  await run(false);
  const scanMs = Math.round(performance.now() - started);
  assert.equal(committed, count);
  assert.equal(reads - count, limits.maxBatchRecords);
  assert.equal(root.leafCount, BigInt(count));
  const encodeStart = performance.now();
  await pipeline(encodeHistoricalArchive(rows(), options), createWriteStream(archive, { flags: "wx" }));
  const encodeMs = Math.round(performance.now() - encodeStart);
  const archiveBytes = statSync(archive).size;
  const restoreStart = performance.now();
  let staged = 0,
    published = false;
  const result = await reconstructHistoricalArchive(
    createReadStream(archive, { highWaterMark: 16384 }),
    root,
    { ...options, maxArchiveBytes: BigInt(archiveBytes), maxDecodedArchiveBytes: BigInt(frameBytes + count * 4 + 65536), maxArchiveRecords: BigInt(count) },
    {
      stage(record, index) {
        assert.equal(index, BigInt(staged));
        assert.equal(Buffer.from(record.transactionBytes).readUInt32LE(), staged++);
        if (staged % 128 === 0) metrics.sample();
      },
      commit() {
        assert.equal(staged, count);
        published = true;
      },
      rollback() {
        published = false;
      },
    },
  );
  const restoreMs = Math.round(performance.now() - restoreStart);
  assert(published);
  assert.deepEqual(result.root, root);
  assert.equal(result.byteLength, BigInt(archiveBytes));
  metrics.finish({
    committed,
    interruptedAt,
    replayed: reads - count,
    firstBatchMs,
    restartMs,
    scanMs,
    encodeMs,
    restoreMs,
    maxCheckpointBytes,
    maxDbBytes,
    payloadBytes: count * 256,
    frameBytes,
    archiveBytes,
    recordHeaderBytes: count * 12,
    root: root.hash,
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
