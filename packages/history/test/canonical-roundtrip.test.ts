import { expect, it } from "vitest";
import {
  createRecordIdentity,
  decodeHistoricalRecord,
  encodeHistoricalRecord,
  encodeRecordIdentity,
  equalRecordIdentity,
  type HistoricalRecord,
} from "../src/index.js";

const hash = "1".repeat(32);
function sample(index: number): HistoricalRecord {
  const n = index % 3;
  const size = [1, 63, 64, 65, 255, 256, 4096][index % 7]!;
  const payload = Uint8Array.from({ length: size }, (_, i) => (index * 13 + i * 31) & 255);
  const identity = createRecordIdentity({
    genesisHash: hash,
    programId: hash,
    blockHash: hash,
    slot: index === 0 ? 0n : 2n ** 64n - BigInt(index),
    transactionIndex: 0xffff_ffff - index,
    transactionId: { transactionVersion: index % 4 === 0 ? "legacy" : [0, 1, 0xffff_ffff][n]!, scheme: "example.test", bytes: payload },
    instructionPath: Array.from({ length: index % 65 }, (_, i) => i * 256),
    ...(index % 65 !== 0 && index % 2 === 0 ? { eventOrdinal: index === 2 ? 0 : 0xffff_ffff } : {}),
  });
  return {
    schemaVersion: 1,
    identity,
    transactionBytes: payload,
    ...(n === 0 ? {} : { executionMetadataBytes: n === 1 ? new Uint8Array() : Uint8Array.of(0, 0xff, index) }),
  };
}

it("round-trips 130 deterministic records across numeric, length and presence boundaries", () => {
  for (let i = 0; i < 130; i++) {
    const original = sample(i);
    const wire = encodeHistoricalRecord(original);
    const restored = decodeHistoricalRecord(wire);
    expect(equalRecordIdentity(restored.identity, original.identity)).toBe(true);
    expect(restored.transactionBytes).toEqual(original.transactionBytes);
    expect(restored.executionMetadataBytes).toEqual(original.executionMetadataBytes);
    expect(Object.hasOwn(restored, "executionMetadataBytes")).toBe(Object.hasOwn(original, "executionMetadataBytes"));
    expect(Buffer.compare(encodeHistoricalRecord(restored), wire)).toBe(0);
  }
});

it("distinguishes absent, empty and nonempty metadata while preserving the identity", () => {
  const source = sample(0);
  const records = [source, { ...source, executionMetadataBytes: new Uint8Array() }, { ...source, executionMetadataBytes: Uint8Array.of(0) }];
  const frames = records.map((record) => encodeHistoricalRecord(record));
  expect(new Set(frames.map((frame) => Buffer.from(frame).toString("hex"))).size).toBe(3);
  for (const frame of frames) expect(encodeRecordIdentity(decodeHistoricalRecord(frame).identity)).toEqual(encodeRecordIdentity(source.identity));
});

it("ignores property order and local storage annotations", () => {
  const source = sample(2);
  const reordered = {
    compression: "none",
    position: 999n,
    observer: "example",
    executionMetadataBytes: source.executionMetadataBytes!,
    transactionBytes: source.transactionBytes,
    identity: structuredClone(source.identity),
    schemaVersion: 1,
  };
  expect(encodeHistoricalRecord(reordered)).toEqual(encodeHistoricalRecord(source));
});

it("isolates original payloads, offset Buffer views, encoded frames and decoded bytes", () => {
  const source = sample(2);
  const expected = encodeHistoricalRecord(source);
  const wire = encodeHistoricalRecord(source);
  source.transactionBytes.fill(9);
  source.executionMetadataBytes!.fill(9);
  expect(wire).toEqual(expected);
  const padded = Buffer.concat([Buffer.alloc(17), wire, Buffer.alloc(5)]);
  const view = padded.subarray(17, -5);
  const first = decodeHistoricalRecord(view);
  const second = decodeHistoricalRecord(view);
  first.transactionBytes.fill(7);
  first.executionMetadataBytes!.fill(8);
  first.identity.transactionId.bytes.fill(3);
  expect(Uint8Array.from(view)).toEqual(expected);
  padded.fill(0);
  expect(encodeHistoricalRecord(second)).toEqual(expected);
});
