import { expect, it } from "vitest";
import {
  computeMerkleRoot,
  createRecordIdentity,
  createVerificationPolicy,
  decodeVerificationCheckpoint,
  encodeHistoricalArchive,
  encodeHistoricalRecord,
  HistoryError,
  reconstructHistoricalArchive,
  resolveExpectedCoverage,
  resolveVerificationLimits,
  validateManifest,
  verifyCheckpointedStream,
  verifyHistoricalStream,
  type CheckpointStore,
  type HistoricalRecord,
  type HistoricalScope,
} from "../src/index.js";

const hash = (i: number) => "1".repeat(31) + "123456789"[i]!;
const scope: HistoricalScope = {
  genesisHash: hash(1),
  programId: hash(2),
  commitment: "finalized",
  startSlot: 1n,
  endSlotExclusive: 2n,
  filterVersion: 1,
  orderingVersion: 1,
};
const policy = createVerificationPolicy(scope);
const limits = {
  maxRecordBytes: 1024,
  maxIdentifierBytes: 64,
  maxBatchRecords: 7,
  maxBatchBytes: 1536,
  maxInFlightBytes: 8192,
  maxCheckpointBytes: 4096,
  maxConcurrency: 3,
};
const options = { treeId: "adversarial", scope, limits };
const error = (code: string) => expect.objectContaining({ name: "HistoryError", code });

function record(i: number): HistoricalRecord {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(i);
  const identity = createRecordIdentity({
    ...scope,
    slot: 1n,
    blockHash: hash(3),
    transactionIndex: i,
    instructionPath: [],
    transactionId: { scheme: "opaque", transactionVersion: 2, bytes },
  });
  return { schemaVersion: 1, identity, transactionBytes: bytes, executionMetadataBytes: new Uint8Array((i * 257) % 801).fill(i) };
}

function random(seed: number) {
  return (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * max);
  };
}

it.each(["none", "prefix-rle"] as const)("rolls back seeded %s mutations across hostile chunk boundaries", async (compression) => {
  const rows = [record(0), record(1), record(2)];
  const config = { ...options, compression };
  const root = await computeMerkleRoot(rows, config);
  const chunks: Uint8Array[] = [];
  for await (const chunk of encodeHistoricalArchive(rows, config)) chunks.push(chunk);
  const original = Buffer.concat(chunks);
  const next = random(0x1515);
  let afterStaging = 0;
  for (let round = 0; round < 96; round++) {
    const input = Buffer.from(original);
    const index = next(input.length);
    input[index] = input[index]! ^ (1 << next(8));
    const cut = round % 4 === 0 ? next(input.length) : input.length;
    let closed = false,
      published = 0,
      rolledBack = 0,
      staged = 0;
    function* source() {
      const scratch = Buffer.alloc(66);
      try {
        for (let i = 0; i < cut;) {
          const n = Math.min(cut - i, 1 + next(64));
          input.copy(scratch, 1, i, i + n);
          yield scratch.subarray(1, n + 1);
          i += n;
        }
      } finally {
        closed = true;
      }
    }
    await expect(
      reconstructHistoricalArchive(source(), root, config, {
        stage() {
          staged++;
        },
        commit() {
          published++;
        },
        rollback() {
          rolledBack++;
          if (staged) afterStaging++;
        },
      }),
    ).rejects.toBeInstanceOf(HistoryError);
    expect({ closed, published, rolledBack }).toEqual({ closed: true, published: 0, rolledBack: 1 });
  }
  expect(afterStaging > 0).toBe(true);
});

it("keeps operation IDs and the Merkle root stable through repeated lost acknowledgements at partial byte boundaries", async () => {
  const input = Array.from({ length: 137 }, (_, i) => encodeHistoricalRecord(record(i)));
  async function run(interrupt: boolean) {
    let durable: Uint8Array | null = null;
    const commits: string[] = [];
    let restarts = 0;
    const lost = new Error("lost acknowledgement");
    const store: CheckpointStore = {
      load: () => durable,
      commit({ batch, checkpoint, expected, cursor }) {
        expect(expected).toEqual(durable);
        expect(batch.byteLength <= limits.maxBatchBytes).toBe(true);
        expect(checkpoint.length <= limits.maxCheckpointBytes).toBe(true);
        commits.push(cursor.operationId);
        durable = checkpoint;
        if (interrupt && commits.length % 3 === 0) throw lost;
        return "committed";
      },
    };
    for (;;) {
      try {
        const stream = verifyCheckpointedStream((head) => input.slice(Number(head?.replayFrom ?? 0n)), policy, {
          partitionId: "p",
          sourceRef: "seed",
          store,
          limits,
          merkleTreeId: options.treeId,
        });
        for await (const { batch } of stream) expect(batch.results.every((row) => row.result.dependency === "blocked")).toBe(true);
        break;
      } catch (cause) {
        if (cause !== lost || ++restarts > input.length) throw cause;
      }
    }
    expect(interrupt && restarts > 1).toBe(interrupt);
    const head = await decodeVerificationCheckpoint(durable!, resolveVerificationLimits(limits));
    expect(head.nextIndex).toBe(BigInt(input.length));
    expect(head.merkle!.root).toEqual(await computeMerkleRoot(input, options));
    return commits;
  }
  expect(await run(true)).toEqual(await run(false));
});

it("rejects a late duplicate without publishing the incomplete batch or pulling another row", async () => {
  const total = 4097;
  let produced = 0,
    committed = 0,
    closed = false;
  function* rows() {
    try {
      for (let i = 0; i <= total; i++) {
        produced++;
        yield record(Math.min(i, total - 1));
      }
      throw new Error("read past duplicate");
    } finally {
      closed = true;
    }
  }
  async function scan() {
    for await (const batch of verifyHistoricalStream(rows(), policy, { limits })) {
      committed += batch.results.length;
      expect(produced <= committed + 1).toBe(true);
      expect(batch.byteLength <= limits.maxBatchBytes).toBe(true);
      expect(batch.results.length <= limits.maxBatchRecords).toBe(true);
    }
  }
  await expect(scan()).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  expect(closed).toBe(true);
  expect(produced).toBe(total + 1);
  expect(committed >= total - limits.maxBatchRecords && committed <= total).toBe(true);
});

it("rejects oversized sparse declarations before inspecting their first element", () => {
  const ranges = new Array(0xffffffff);
  Object.defineProperty(ranges, 0, {
    get() {
      throw new Error("read before limit");
    },
  });
  expect(() => validateManifest({ schemaVersion: 1, manifestRef: "huge", scope, ranges, expectedRecords: 0n })).toThrowError(error("LIMIT_EXCEEDED"));
});

it("reserves a 300M gap without filling it and rejects overflowing cardinalities", () => {
  const counts = [65535n, 1n, 1n, 300000000n - 65538n, 1n];
  const manifest = (sizes: bigint[]) =>
    validateManifest(
      {
        schemaVersion: 1,
        manifestRef: "sparse",
        expectedRecords: sizes.reduce((sum, n) => sum + n, 0n),
        scope: { ...scope, endSlotExclusive: BigInt(sizes.length + 1) },
        ranges: sizes.map((expectedRecords, i) => {
          const slot = BigInt(i + 1);
          return {
            startSlot: slot,
            endSlotExclusive: slot + 1n,
            evidenceRef: "synthetic",
            status: i % 2 ? "missing" : "available",
            blocks: [{ slot, parentSlot: slot - 1n, previousBlockhash: hash(i), blockHash: hash(i + 1), expectedRecords }],
          };
        }),
      },
      resolveVerificationLimits({ maxIntervals: 5 }),
    );
  const coverage = resolveExpectedCoverage(manifest(counts), () => true);
  expect(coverage.positions.map((p) => p.startPosition)).toEqual([0n, 65535n, 65536n, 65537n, 299999999n]);
  expect(coverage.missingRecords).toBe(300000000n - 65537n);
  expect(() => manifest([(1n << 64n) - 1n, 1n])).toThrowError(error("INVALID_MANIFEST"));
});
