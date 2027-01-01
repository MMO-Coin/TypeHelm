import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  computeMerkleRoot,
  decodeHistoricalArchive,
  decodeHistoricalRecord,
  encodeHistoricalArchive,
  encodeHistoricalRecord,
  verifyHistoricalArchive,
  reconstructHistoricalArchive,
  type ArchiveOptions,
  type HistoricalRecord,
} from "../src/index.js";
import { compressFrame, expandFrame } from "../src/compression.js";

const raw = Buffer.from(JSON.parse(readFileSync(new URL("./fixtures/archive-v1.json", import.meta.url), "utf8"))[1].hex, "hex");
const golden = Buffer.from(JSON.parse(readFileSync(new URL("./fixtures/archive-prefix-rle-v1.json", import.meta.url), "utf8")).hex, "hex");
const offset = 10 + raw.readUInt16LE(8);
const legacy = decodeHistoricalRecord(raw.subarray(offset + 4, -44));
const { genesisHash, programId } = legacy.identity;
const scope = { genesisHash, programId, commitment: "finalized", startSlot: 0n, endSlotExclusive: 1n << 64n, filterVersion: 1, orderingVersion: 1 } as const;
const config = { treeId: "golden", scope };
const packed = { ...config, compression: "prefix-rle" } as const;
const fail = (code: string) => expect.objectContaining({ name: "HistoryError", code });
const invalid = fail("INVALID_ARCHIVE");
const limit = fail("LIMIT_EXCEEDED");
function row(i: number): HistoricalRecord {
  return {
    ...legacy,
    identity: { ...legacy.identity, transactionIndex: i },
    transactionBytes: Uint8Array.of(i, 42),
    ...(i === 0 ? {} : { executionMetadataBytes: new Uint8Array(i === 1 ? 0 : 8192).fill(i) }),
  };
}
const records = [row(0), row(1), row(2), row(3)];
async function encode(input: Parameters<typeof encodeHistoricalArchive>[0], options: ArchiveOptions = packed) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of encodeHistoricalArchive(input, options)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

it("matches an independently encoded compressed fixture while keeping raw THAR bytes unchanged", async () => {
  const root = await computeMerkleRoot([legacy], config);
  expect(await encode([legacy], config)).toEqual(raw);
  expect(await encode([legacy], { ...config, compression: "none" })).toEqual(raw);
  expect(await encode([legacy])).toEqual(golden);
  expect(golden.length < raw.length).toBe(true);
  expect(golden.subarray(-44)).toEqual(raw.subarray(-44));
  expect((await decodeHistoricalArchive(golden, root, config)).records).toEqual([legacy]);
  await expect(verifyHistoricalArchive(golden, root, { ...config, compression: "none" })).rejects.toThrowError(fail("ARCHIVE_INTEGRITY_MISMATCH"));
  await expect(verifyHistoricalArchive(raw, root, packed)).rejects.toThrowError(fail("ARCHIVE_INTEGRITY_MISMATCH"));
  const empty = await encode([]);
  expect((await decodeHistoricalArchive(empty, await computeMerkleRoot([], config), packed)).records).toHaveLength(0);
});

it("produces the same bytes across batching, mixed inputs, and one-byte chunks", async () => {
  const expected = await computeMerkleRoot(records, config),
    encoded = await encode(records);
  async function* mixed() {
    for (const [index, record] of records.entries()) yield index % 2 ? encodeHistoricalRecord(record) : record;
  }
  expect(await encode(mixed(), { ...packed, limits: { maxBatchRecords: 1 } })).toEqual(encoded);
  const second = offset + 12 + encoded.readUInt32LE(offset + 8);
  expect(encoded.readUInt32LE(second + 4) > 0).toBe(true);
  const joined = await decodeHistoricalArchive(
    Array.from(encoded, (b) => Uint8Array.of(b)),
    expected,
    config,
  );
  expect(joined.records).toEqual(records);
  expect(joined.byteLength).toBe(BigInt(encoded.length));
  expect(joined.root).toEqual(expected);
  expect(await encode(joined.records)).toEqual(encoded);
  expect(await encode(joined.records, config)).toEqual(await encode(records, config));
});

it("encodes canonical literals, fallback, prefix cap and run boundaries", () => {
  const empty = new Uint8Array();
  for (const [length, bytes] of [
    [2, [9, 9]],
    [3, [254, 9]],
    [128, [129, 9]],
    [129, [129, 9, 0, 9]],
    [130, [129, 9, 1, 9, 9]],
    [131, [129, 9, 254, 9]],
  ] as const) {
    const input = new Uint8Array(length).fill(9);
    const part = compressFrame(input, empty, 64);
    expect([...part.payload]).toEqual(bytes);
    expect(expandFrame(length, 0, part.payload, empty, 64)).toEqual(input);
  }
  const data = Uint8Array.from({ length: 1024 }, (_, i) => i % 251);
  const part = compressFrame(data, data, 64);
  expect(part.payload.length).toBe(768);
  expect(expandFrame(data.length, 256, part.payload, data, 64)).toEqual(data);
  // A compressible literal representation and a short prefix are ambiguous.
  expect(() => expandFrame(3, 0, Uint8Array.of(7, 7, 7), empty, 64)).toThrowError(invalid);
  expect(() => expandFrame(3, 0, Uint8Array.of(1, 2, 3), Uint8Array.of(1), 64)).toThrowError(invalid);
  expect(() => expandFrame(6, 0, Uint8Array.of(254, 7, 254, 7), empty, 64)).toThrowError(invalid);
});

it("round trips seeded mixed binary data through the packet boundaries", () => {
  let state = 27;
  const random = () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0);
  let previous: Uint8Array = new Uint8Array();
  for (let i = 1; i <= 120; i++) {
    const input = new Uint8Array(257 + (random() % 4000));
    const n = Math.min(previous.length, random() % 257);
    input.set(previous.subarray(0, n));
    for (let p = n; p < input.length;) {
      const length = (random() % 161) + 1;
      if (random() % 5 < 2) input.fill(random() % 256, p, p + length);
      else for (let k = p; k < Math.min(p + length, input.length); k++) input[k] = random() >>> 24;
      p += length;
    }
    const { length, payload } = compressFrame(input, previous, 64);
    const prefix = new DataView(length.buffer).getUint32(4, true);
    expect(Buffer.compare(input, expandFrame(input.length, prefix, payload, previous, 64))).toBe(0);
    previous = input.slice(0, 256);
  }
});

it("bounds wire size, decoded size, materialization and expansion independently", async () => {
  const expected = await computeMerkleRoot(records, config),
    encoded = await encode(records);
  const maxDecodedArchiveBytes = BigInt((await encode(records, config)).length);
  const exact = { ...packed, maxArchiveBytes: BigInt(encoded.length), maxDecodedArchiveBytes };
  expect((await verifyHistoricalArchive(encoded, expected, exact)).byteLength).toBe(exact.maxArchiveBytes);
  expect(await encode(records, exact)).toEqual(encoded);
  for (const opts of [
    { ...exact, maxDecodedArchiveBytes: maxDecodedArchiveBytes - 1n },
    { ...exact, maxArchiveBytes: exact.maxArchiveBytes - 1n },
    { ...exact, maxExpansionRatio: 1 },
  ]) {
    await expect(verifyHistoricalArchive(encoded, expected, opts)).rejects.toThrowError(limit);
    await expect(encode(records, opts)).rejects.toThrowError(limit);
  }
  const small = { ...packed, limits: { maxRecordBytes: 10000, maxBatchBytes: 10000 } };
  await expect(decodeHistoricalArchive(encoded, expected, small)).rejects.toThrowError(limit);
  expect((await verifyHistoricalArchive(encoded, expected, small)).root).toEqual(expected);
  for (const value of [0, -1, 1.5, 65, NaN]) await expect(encode(records, { ...packed, maxExpansionRatio: value })).rejects.toThrowError(fail("INVALID_LIMIT"));
  await expect(encode(records, { ...packed, maxDecodedArchiveBytes: -1n })).rejects.toThrowError(fail("INVALID_LIMIT"));
  await expect(encode(records, { ...packed, compression: "unknown" as "none" })).rejects.toThrowError(fail("UNSUPPORTED_SCHEMA"));
});

it("rejects hostile sizes before pulling payloads or staging records", async () => {
  const root = await computeMerkleRoot([legacy], config);
  for (const [size, prefix, stored, error] of [
    [0xffffffff, 0, 1, limit],
    [8000, 0, 1, limit],
    [100, 0, 0, invalid],
    [100, 1, 1, invalid],
    [100, 0, 101, invalid],
    [100, 0, 0xffffffff, invalid],
  ] as const) {
    const next = vi.fn(),
      stage = vi.fn();
    async function* source() {
      const start = Buffer.from(golden.subarray(0, offset + 12));
      start.writeUInt32LE(size, offset);
      start.writeUInt32LE(prefix, offset + 4);
      start.writeUInt32LE(stored, offset + 8);
      yield start;
      next();
      yield golden.subarray(offset + 12);
    }
    await expect(reconstructHistoricalArchive(source(), root, config, { stage, commit: vi.fn(), rollback: vi.fn() })).rejects.toThrowError(error);
    expect(next.mock.calls).toHaveLength(0);
    expect(stage.mock.calls).toHaveLength(0);
  }
});

it("rejects packet overflow, underfill, reserved controls, truncated archives and damaged evidence", async () => {
  for (const input of [[128], [255, 0], [129, 42], [254], [1, 4], [254, 4]])
    expect(() => expandFrame(8, 0, Uint8Array.from(input), new Uint8Array(), 64)).toThrowError(invalid);
  const root = await computeMerkleRoot([legacy], config);
  for (const n of [offset + 5, offset + 11, golden.length - 45, golden.length - 1])
    await expect(verifyHistoricalArchive(golden.subarray(0, n), root, config)).rejects.toThrowError(invalid);
  const changed = await encode([{ ...legacy, transactionBytes: Uint8Array.of(0, 2, 255) }]);
  await expect(verifyHistoricalArchive(changed, root, config)).rejects.toThrowError(fail("ARCHIVE_INTEGRITY_MISMATCH"));
});
