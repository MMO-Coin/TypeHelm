import { expect, it } from "vitest";
import {
  HistoryError,
  decodeHistoricalRecord,
  decodeRecordIdentity,
  encodeHistoricalRecord,
  encodeRecordIdentity,
  resolveVerificationLimits,
  type HistoricalRecord,
} from "../src/index.js";

const hash = "1".repeat(32);
const record: HistoricalRecord = {
  schemaVersion: 1,
  identity: {
    identityVersion: 1,
    genesisHash: hash,
    programId: hash,
    slot: 10n,
    blockHash: hash,
    transactionIndex: 0,
    transactionId: { transactionVersion: 1, scheme: "example", bytes: Uint8Array.of(1, 2, 3, 4) },
    instructionPath: [0, 3],
    eventOrdinal: 0,
  },
  transactionBytes: Uint8Array.of(1, 0, 255),
  executionMetadataBytes: Uint8Array.of(0, 1),
};
const frame = encodeHistoricalRecord(record);
const key = encodeRecordIdentity(record.identity);

it("rejects every truncated prefix with a typed error", () => {
  for (let i = 0; i < frame.length; i++) expect(() => decodeHistoricalRecord(frame.subarray(0, i))).toThrow(HistoryError);
  for (let i = 0; i < key.length; i++) expect(() => decodeRecordIdentity(key.subarray(0, i))).toThrow(HistoryError);
});

it("rejects trailing data, frame concatenation and crossed magic values", () => {
  expect(() => decodeHistoricalRecord(Buffer.concat([frame, frame]))).toThrow(HistoryError);
  expect(() => decodeRecordIdentity(Buffer.concat([key, Buffer.of(0)]))).toThrow(HistoryError);
  expect(() => decodeRecordIdentity(frame)).toThrow(HistoryError);
  expect(() => decodeHistoricalRecord(key)).toThrow(HistoryError);
});

it("confines the identity parser to its declared frame even if the outer lengths are valid", () => {
  for (const delta of [-1, 1]) {
    const changed = Buffer.concat([
      frame.subarray(0, 9),
      key.subarray(0, key.length + delta),
      Buffer.alloc(Math.max(delta, 0)),
      frame.subarray(9 + key.length),
    ]);
    changed.writeUInt32LE(key.length + delta, 5);
    expect(() => decodeHistoricalRecord(changed)).toThrowError(expect.objectContaining({ code: "INVALID_IDENTITY" }));
  }
});

it("rejects an empty wire transaction even with a valid metadata field", () => {
  const end = 9 + key.length;
  const empty = Buffer.concat([frame.subarray(0, end), Buffer.alloc(4), frame.subarray(end + 4 + record.transactionBytes.length)]);
  expect(() => decodeHistoricalRecord(empty)).toThrowError(expect.objectContaining({ code: "INVALID_RECORD" }));
});

it("enforces the inclusive budget on the entire frame and the nested identifier", () => {
  const exact = resolveVerificationLimits({ maxIdentifierBytes: 4, maxRecordBytes: frame.length });
  expect(encodeHistoricalRecord(record, exact)).toEqual(frame);
  expect(decodeHistoricalRecord(frame, exact)).toEqual(record);
  for (const limits of [
    { ...exact, maxRecordBytes: frame.length - 1 },
    { ...exact, maxIdentifierBytes: 3 },
  ]) {
    expect(() => encodeHistoricalRecord(record, limits)).toThrowError(expect.objectContaining({ code: "LIMIT_EXCEEDED" }));
    expect(() => decodeHistoricalRecord(frame, limits)).toThrowError(expect.objectContaining({ code: "LIMIT_EXCEEDED" }));
  }
});

it.each([null, undefined, "THRC", 0, new Uint16Array(1), new DataView(new ArrayBuffer(8)), { byteLength: 4 }])("rejects invalid byte inputs %#", (input) => {
  expect(() => decodeHistoricalRecord(input as Uint8Array)).toThrow(HistoryError);
  expect(() => decodeRecordIdentity(input as Uint8Array)).toThrow(HistoryError);
});

it.each([
  { schemaVersion: 0 },
  { schemaVersion: "1" },
  { schemaVersion: NaN },
  { schemaVersion: -1 },
  { schemaVersion: 1.1 },
  { identity: null },
  { identity: { ...record.identity, identityVersion: undefined } },
  { transactionBytes: new Uint8Array() },
  { transactionBytes: null },
  { transactionBytes: [1] },
  { executionMetadataBytes: null },
  { executionMetadataBytes: undefined },
])("rejects invalid record fields %#", (change) => {
  expect(() => encodeHistoricalRecord({ ...record, ...change } as HistoricalRecord)).toThrow(HistoryError);
});

it("rejects unsupported versions instead of rewriting them to v1", () => {
  expect(() => encodeHistoricalRecord({ ...record, schemaVersion: 2 })).toThrowError(expect.objectContaining({ code: "UNSUPPORTED_SCHEMA" }));
  expect(() => encodeHistoricalRecord({ ...record, identity: { ...record.identity, identityVersion: 2 } })).toThrowError(
    expect.objectContaining({ code: "UNSUPPORTED_SCHEMA" }),
  );
});

it("never reads inherited fields or executes record getters", () => {
  expect(() => encodeHistoricalRecord(Object.create(record))).toThrow(HistoryError);
  for (const name of Object.keys(record)) {
    const input = Object.defineProperty({ ...record }, name, {
      get: () => {
        throw new Error("getter ran");
      },
    });
    expect(() => encodeHistoricalRecord(input)).toThrow(HistoryError);
  }
});

it("rejects views with shadowed sizes", () => {
  const fake = Object.defineProperties(frame.slice(), { length: { value: 1 }, byteLength: { value: 1 } });
  expect(() => decodeHistoricalRecord(fake)).toThrow(HistoryError);
  expect(() => encodeHistoricalRecord({ ...record, transactionBytes: fake })).toThrow(HistoryError);
  const accessor = Object.defineProperty(frame.slice(), "byteLength", {
    get() {
      throw new Error("getter ran");
    },
  });
  expect(() => decodeHistoricalRecord(accessor)).toThrow(HistoryError);
});
