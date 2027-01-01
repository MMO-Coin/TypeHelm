import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  computeMerkleRoot,
  createRecordIdentity,
  decodeHistoricalArchive,
  decodeHistoricalRecord,
  encodeHistoricalArchive,
  encodeHistoricalRecord,
  reconstructHistoricalArchive,
  resolveExpectedCoverage,
  validateManifest,
  verifyHistoricalArchive,
  type HistoricalRecord,
  type ArchiveOptions,
  type ArchiveSink,
  type MerkleRoot,
  type VerifiedArchive,
} from "../src/index.js";

const hash = (n: number) => "1".repeat(31) + "123456789"[n]!;
const scope = {
  genesisHash: hash(0),
  programId: hash(1),
  commitment: "finalized",
  startSlot: 0n,
  endSlotExclusive: 1n << 64n,
  filterVersion: 1,
  orderingVersion: 1,
} as const;
const options = { treeId: "golden", scope };
const fail = (code: string) => expect.objectContaining({ name: "HistoryError", code });
const mismatch = fail("ARCHIVE_INTEGRITY_MISMATCH");
const invalid = fail("INVALID_ARCHIVE");
const limited = fail("LIMIT_EXCEEDED");

function row(i: number): HistoricalRecord {
  return {
    schemaVersion: 1,
    identity: createRecordIdentity({
      ...scope,
      blockHash: hash(3),
      slot: 10n,
      transactionIndex: i,
      transactionId: { transactionVersion: i === 0 ? "legacy" : i === 1 ? 0 : i === 2 ? 1 : 77, scheme: "opaque", bytes: Uint8Array.of(i, 255) },
      instructionPath: [0],
    }),
    transactionBytes: Uint8Array.of(i, 42),
    ...(i === 0 ? {} : { executionMetadataBytes: i === 1 ? new Uint8Array() : Uint8Array.of(7, i) }),
  };
}
const records = Array.from({ length: 5 }, (_, i) => row(i));
const frames = records.map((record) => encodeHistoricalRecord(record));
async function encode(input: Parameters<typeof encodeHistoricalArchive>[0] = records, config: ArchiveOptions = options) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of encodeHistoricalArchive(input, config)) chunks.push(chunk);
  return Buffer.concat(chunks);
}
function sink() {
  const staged: HistoricalRecord[] = [];
  const published: HistoricalRecord[] = [];
  const store: ArchiveSink = {
    stage(record, index) {
      expect(index).toBe(BigInt(staged.length));
      staged.push(record);
    },
    commit() {
      published.push(...staged);
      staged.length = 0;
    },
    rollback() {
      staged.length = 0;
    },
  };
  return { store, staged, published };
}

// Independent wire fixtures use the first THRC golden frame and the H0.10 roots.
const vectors: { count: number; root: string; hex: string }[] = JSON.parse(readFileSync(new URL("./fixtures/archive-v1.json", import.meta.url), "utf8"));
it.each(vectors)("round trips the THAR v1 golden archive with $count records", async (vector) => {
  const legacy = JSON.parse(readFileSync(new URL("./fixtures/canonical-record-v1.json", import.meta.url), "utf8"))[0].hex;
  const input = vector.count ? [Buffer.from(legacy, "hex")] : [];
  const expected = await computeMerkleRoot(input, options);
  expect(expected.hash).toBe(vector.root);
  const bytes = Buffer.from(vector.hex, "hex");
  expect((await encode(input)).toString("hex")).toBe(vector.hex);
  const result = await decodeHistoricalArchive(bytes, expected, options);
  expect(result).toEqual({
    schemaVersion: 1,
    archiveIntegrity: "matched",
    root: expected,
    byteLength: BigInt(bytes.length),
    records: input.map((frame) => decodeHistoricalRecord(frame)),
  });
  expect(Object.isFrozen(result.records)).toBe(true);
  expect(await encode(result.records)).toEqual(bytes);
});

it("rebuilds identical bytes across chunk sizes, reused buffers, offsets, mixed frames and batching", async () => {
  const bytes = await encode(),
    expected = await computeMerkleRoot(records, options);
  async function* mixed() {
    for (const [i, record] of records.entries()) yield i % 2 ? frames[i]! : record;
  }
  expect(await encode(mixed(), { ...options, limits: { maxBatchRecords: 1 } })).toEqual(bytes);
  for (const size of [1, 3, 7, 32, 127, 1024]) {
    async function* chunks() {
      const scratch = Buffer.alloc(size + 2);
      for (let i = 0; i < bytes.length; i += size) {
        const count = bytes.copy(scratch, 1, i, i + size);
        yield scratch.subarray(1, count + 1);
        scratch.fill(0);
        yield new Uint8Array();
      }
    }
    const restored = await decodeHistoricalArchive(chunks(), expected, options);
    expect(restored.records).toEqual(records);
    expect(await encode(restored.records)).toEqual(bytes);
  }
});

it("rejects every unknown format tag, corrupt header, footer, and trailing bytes", async () => {
  const bytes = await encode(),
    expected = await computeMerkleRoot(records, options);
  for (const [offset, error] of [
    [0, invalid],
    [4, fail("UNSUPPORTED_SCHEMA")],
    [5, fail("UNSUPPORTED_SCHEMA")],
    [6, fail("UNSUPPORTED_SCHEMA")],
    [7, fail("UNSUPPORTED_SCHEMA")],
    [8, invalid],
    [15, mismatch],
    [bytes.length - 40, mismatch],
    [bytes.length - 1, mismatch],
  ] as const) {
    const bad = Buffer.from(bytes);
    bad[offset] = bad[offset]! ^ 0x80;
    await expect(verifyHistoricalArchive(bad, expected, options)).rejects.toThrowError(error);
  }
  for (const n of [0, 1, 9, 10, 12, bytes.length - 45, bytes.length - 43, bytes.length - 1])
    await expect(verifyHistoricalArchive(bytes.subarray(0, n), expected, options)).rejects.toThrowError(invalid);
  await expect(verifyHistoricalArchive([bytes, Uint8Array.of(0)], expected, options)).rejects.toThrowError(invalid);
  await expect(verifyHistoricalArchive(Buffer.concat([bytes, bytes]), expected, options)).rejects.toThrowError(invalid);
});

it("requires an independent pin even for a self-consistent rewritten archive", async () => {
  const bytes = await encode(),
    expected = await computeMerkleRoot(records, options);
  const altered = await encode([...records.slice(0, -1), { ...row(4), executionMetadataBytes: Uint8Array.of(8, 4) }]);
  await expect(verifyHistoricalArchive(altered, expected, options)).rejects.toThrowError(mismatch);
  const swap = Buffer.from(bytes);
  swap[swap.length - 45] = 9;
  await expect(verifyHistoricalArchive(swap, expected, options)).rejects.toThrowError(mismatch);
  await expect(verifyHistoricalArchive(bytes, null as unknown as MerkleRoot, options)).rejects.toThrowError(fail("MISSING_EVIDENCE"));
  for (const pin of [
    { ...expected, leafCount: 4n },
    { ...expected, leafCount: 6n },
    { ...expected, leafCount: 1n << 64n },
    { ...expected, schemaVersion: 2 },
    { ...expected, hash: "f".repeat(64) },
  ])
    await expect(verifyHistoricalArchive(bytes, pin as MerkleRoot, options)).rejects.toThrowError(mismatch);
  const open = vi.fn(function* () {
    yield bytes;
  });
  for (const config of [
    { ...options, treeId: "changed" },
    { ...options, scope: { ...scope, filterVersion: 2 } },
  ])
    await expect(verifyHistoricalArchive({ [Symbol.iterator]: open }, expected, config)).rejects.toThrowError(mismatch);
  expect(open.mock.calls).toHaveLength(0);
});

it("validates canonical ordering, frame lengths, versions and scope on both paths", async () => {
  const expected = await computeMerkleRoot(records, options),
    bytes = await encode();
  const start = 10 + bytes.readUInt16LE(8),
    second = start + 4 + frames[0]!.length,
    third = second + 4 + frames[1]!.length;
  for (const rows of [
    [row(1), row(0)],
    [row(0), row(0)],
  ])
    await expect(encode(rows)).rejects.toThrowError(fail("CONFLICTING_EVIDENCE"));
  await expect(encode(records, { ...options, scope: { ...scope, genesisHash: hash(4) } })).rejects.toThrowError(fail("NETWORK_MISMATCH"));
  const firstFrame = bytes.subarray(start, second),
    secondFrame = bytes.subarray(second, third);
  for (const body of [
    [secondFrame, firstFrame],
    [firstFrame, firstFrame],
  ]) {
    await expect(verifyHistoricalArchive([bytes.subarray(0, start), ...body, bytes.subarray(third)], expected, options)).rejects.toThrowError(
      fail("CONFLICTING_EVIDENCE"),
    );
  }
  const wrong = Buffer.from(bytes);
  wrong[start + 8] = 2;
  await expect(verifyHistoricalArchive(wrong, expected, options)).rejects.toThrowError(fail("UNSUPPORTED_SCHEMA"));
  wrong.writeUInt32LE(3, start);
  await expect(verifyHistoricalArchive(wrong, expected, options)).rejects.toThrowError(fail("INVALID_RECORD"));
  wrong.writeUInt32LE(0xffffffff, start);
  await expect(verifyHistoricalArchive(wrong.subarray(0, start + 4), expected, options)).rejects.toThrowError(limited);
});

it("bounds archive work and materialization independently of streaming verification", async () => {
  const expected = await computeMerkleRoot(records, options),
    bytes = await encode();
  const exact = { ...options, maxArchiveBytes: BigInt(bytes.length), maxArchiveRecords: 5n };
  expect((await verifyHistoricalArchive(bytes, expected, exact)).byteLength).toBe(BigInt(bytes.length));
  for (const config of [
    { ...exact, maxArchiveBytes: exact.maxArchiveBytes - 1n },
    { ...exact, maxArchiveRecords: 4n },
    { ...options, limits: { maxIdentifierBytes: 2, maxRecordBytes: 100 } },
  ]) {
    await expect(verifyHistoricalArchive(bytes, expected, config)).rejects.toThrowError(limited);
    await expect(encode(records, config)).rejects.toThrowError(limited);
  }
  for (const maxArchiveRecords of [-1n, 1n << 64n, 3 as unknown as bigint])
    await expect(verifyHistoricalArchive(bytes, expected, { ...options, maxArchiveRecords })).rejects.toThrowError(fail("INVALID_LIMIT"));
  const small = { ...options, limits: { maxBatchRecords: 2, maxIdentifierBytes: 2, maxRecordBytes: 200, maxBatchBytes: 300 } };
  await expect(decodeHistoricalArchive(bytes, expected, small)).rejects.toThrowError(limited);
  expect((await verifyHistoricalArchive(bytes, expected, small)).root).toEqual(expected);
  await expect(
    verifyHistoricalArchive(bytes, expected, { ...small, limits: { ...small.limits, maxInFlightBytes: 350, maxCheckpointBytes: 200 } }),
  ).rejects.toThrowError(limited);
});

it("checks sparse manifest context without filling or renumbering missing records", async () => {
  const missing = (1n << 53n) + 3n;
  const window = { ...scope, startSlot: 9n, endSlotExclusive: 11n };
  function snapshot(evidenceRef: string) {
    return resolveExpectedCoverage(
      validateManifest({
        schemaVersion: 1,
        scope: window,
        manifestRef: "pinned",
        expectedRecords: missing + 5n,
        ranges: [
          {
            startSlot: 9n,
            endSlotExclusive: 10n,
            status: "missing",
            evidenceRef,
            blocks: [{ slot: 9n, parentSlot: 8n, blockHash: hash(2), previousBlockhash: hash(1), expectedRecords: missing }],
          },
          {
            startSlot: 10n,
            endSlotExclusive: 11n,
            status: "available",
            evidenceRef: "block10",
            blocks: [
              { slot: 10n, parentSlot: 9n, blockHash: hash(3), previousBlockhash: hash(2), expectedRecords: 5n, identities: records.map((r) => r.identity) },
            ],
          },
        ],
      }),
      () => true,
    );
  }
  const config = { ...options, scope: window, coverage: snapshot("a") };
  const root = await computeMerkleRoot(records, config),
    bytes = await encode(records, config);
  const result = await decodeHistoricalArchive(bytes, root, { ...config, coverage: snapshot("a") });
  expect(result.root.leafCount).toBe(5n);
  expect(await encode(result.records, config)).toEqual(bytes);
  await expect(verifyHistoricalArchive(bytes, root, { ...config, coverage: snapshot("b") })).rejects.toThrowError(mismatch);
  await expect(verifyHistoricalArchive(bytes, root, { ...options, scope: window })).rejects.toThrowError(mismatch);
});

it("stages with backpressure and publishes only after EOF, including an empty archive", async () => {
  for (const rows of [records, []]) {
    const { store, staged, published } = sink();
    const root = await computeMerkleRoot(rows, options);
    let ended = false;
    async function* input() {
      for await (const chunk of encodeHistoricalArchive(rows, options)) {
        expect(published).toHaveLength(0);
        yield chunk;
      }
      expect(staged).toHaveLength(rows.length);
      ended = true;
    }
    const result = await reconstructHistoricalArchive(input(), root, options, {
      ...store,
      async commit(summary: VerifiedArchive) {
        expect(ended).toBe(true);
        expect(summary.root).toEqual(root);
        await store.commit(summary);
      },
    });
    expect(result.archiveIntegrity).toBe("matched");
    expect(published).toEqual(rows);
    expect(staged).toHaveLength(0);
  }
});

it("checks declared bytes before fetching a frame and actual bytes before staging", async () => {
  const bytes = await encode(),
    expected = await computeMerkleRoot(records, options);
  const offset = 10 + bytes.readUInt16LE(8);
  const next = vi.fn(),
    stage = vi.fn();
  async function* oversized() {
    yield bytes.subarray(0, offset + 4);
    next();
    yield bytes.subarray(offset + 4);
  }
  const config = { ...options, maxArchiveBytes: BigInt(offset + 44 + 4 + frames[0]!.length - 1) };
  await expect(verifyHistoricalArchive(oversized(), expected, config)).rejects.toThrowError(limited);
  expect(next.mock.calls).toHaveLength(0);
  await expect(
    reconstructHistoricalArchive(bytes, expected, { ...options, maxArchiveBytes: BigInt(bytes.length - 1) }, { ...sink().store, stage }),
  ).rejects.toThrowError(limited);
  expect(stage.mock.calls).toHaveLength(0);
});

it("keeps both failures if rollback also fails", async () => {
  const expected = await computeMerkleRoot(records, options);
  const stageError = new Error("stage");
  const cleanupError = new Error("rollback");
  const result = reconstructHistoricalArchive(await encode(), expected, options, {
    ...sink().store,
    stage() {
      throw stageError;
    },
    rollback() {
      throw cleanupError;
    },
  });
  await expect(result).rejects.toMatchObject({ errors: [stageError, cleanupError] });
});

it("closes an interrupted writer and never emits a valid partial archive", async () => {
  const signal = { aborted: false },
    closed = vi.fn();
  async function* input() {
    try {
      yield* records;
    } finally {
      closed();
    }
  }
  const bytes: Uint8Array[] = [];
  async function collect() {
    for await (const chunk of encodeHistoricalArchive(input(), { ...options, abortSignal: signal })) {
      bytes.push(chunk);
      if (bytes.length === 3) signal.aborted = true;
    }
  }
  await expect(collect()).rejects.toThrowError(fail("ABORTED"));
  expect(closed).toHaveBeenCalledOnce();
  await expect(verifyHistoricalArchive(bytes, await computeMerkleRoot([row(0)], options), options)).rejects.toThrowError(invalid);
});

it.each(["root", "truncated", "trailing", "source", "stage", "commit", "abort"])("rolls back provisional records on %s failure", async (mode) => {
  const { store, staged, published } = sink(),
    bytes = await encode(),
    expected = await computeMerkleRoot(records, options);
  const signal = { aborted: false };
  const closed = vi.fn(),
    rollback = vi.fn(store.rollback),
    commit = vi.fn(() => {
      throw new Error("commit");
    });
  async function* input() {
    try {
      if (mode === "root") bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
      yield mode === "truncated" ? bytes.subarray(0, -1) : bytes;
      if (mode === "trailing") yield Uint8Array.of(9);
      if (mode === "source") throw new Error("source");
    } finally {
      closed();
    }
  }
  await expect(
    reconstructHistoricalArchive(
      input(),
      expected,
      { ...options, abortSignal: signal },
      {
        rollback,
        commit,
        async stage(record, index) {
          await store.stage(record, index);
          if (mode === "abort") signal.aborted = true;
          if (mode === "stage") throw new Error("stage");
        },
      },
    ),
  ).rejects.toThrowError(mode === "abort" ? fail("ABORTED") : mode === "root" ? mismatch : mode === "truncated" || mode === "trailing" ? invalid : mode);
  expect(commit.mock.calls).toHaveLength(mode === "commit" ? 1 : 0);
  expect(rollback).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledOnce();
  expect(staged).toHaveLength(0);
  expect(published).toHaveLength(0);
});
