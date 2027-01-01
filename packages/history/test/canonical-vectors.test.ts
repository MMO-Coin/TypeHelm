import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  HistoryError,
  decodeHistoricalRecord,
  decodeRecordIdentity,
  encodeHistoricalRecord,
  encodeRecordIdentity,
  type CanonicalRecordId,
  type HistoricalRecord,
  type HistoryErrorCode,
} from "../src/index.js";

// These fixed wire images were assembled field by field, independently of the SDK.
function fixtures<T>(name: string): T[] {
  return JSON.parse(readFileSync(new URL("./fixtures/" + name + ".json", import.meta.url), "utf8"));
}
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
type KeyVector = Omit<CanonicalRecordId, "slot" | "transactionId"> & {
  name: string;
  hex: string;
  slot: string;
  transactionVersion: "legacy" | number;
  scheme: string;
  identifierHex: string;
};
type RecordVector = { identity: string; schemaVersion: number; transactionHex: string; metadataHex?: string; hex: string };
type Mutation = { name: string; fixture: string; offset: number; patchHex: string };

const keys = fixtures<KeyVector>("identity-v1");
const frames = fixtures<RecordVector>("canonical-record-v1");

function identity({ name, hex, slot, transactionVersion, scheme, identifierHex, ...fields }: KeyVector): CanonicalRecordId {
  return { ...fields, slot: BigInt(slot), transactionId: { transactionVersion, scheme, bytes: bytes(identifierHex) } };
}

it.each(keys)("preserves the $name THID key in both directions", (vector) => {
  const expected = identity(vector);
  const wire = bytes(vector.hex);
  expect(encodeRecordIdentity(expected)).toEqual(wire);
  expect(decodeRecordIdentity(wire)).toEqual(expected);
  expect(encodeRecordIdentity(decodeRecordIdentity(wire))).toEqual(wire);
});

it.each(frames)("matches the full $identity THRC v1 wire image", (vector) => {
  const key = keys.find((candidate) => candidate.name === vector.identity)!;
  const expected: HistoricalRecord = {
    schemaVersion: vector.schemaVersion,
    identity: identity(key),
    transactionBytes: bytes(vector.transactionHex),
    ...(vector.metadataHex === undefined ? {} : { executionMetadataBytes: bytes(vector.metadataHex) }),
  };
  const wire = bytes(vector.hex);
  expect(encodeHistoricalRecord(expected)).toEqual(wire);
  const decoded = decodeHistoricalRecord(wire);
  expect(decoded).toStrictEqual(expected);
  expect(encodeRecordIdentity(decoded.identity)).toEqual(bytes(key.hex));
  expect(encodeHistoricalRecord(decoded)).toEqual(wire);
});

it.each(frames)("rejects or reproduces every single-bit change to $identity exactly", (vector) => {
  const wire = bytes(vector.hex);
  for (let bit = 0; bit < wire.length * 8; bit++) {
    const changed = wire.slice();
    const index = bit >> 3;
    changed[index] = changed[index]! ^ (1 << (bit % 8));
    let decoded: HistoricalRecord;
    try {
      decoded = decodeHistoricalRecord(changed);
    } catch (error) {
      if (!(error instanceof HistoryError)) throw error;
      continue;
    }
    // A mutation in opaque evidence can still be structurally valid.
    expect(Buffer.compare(encodeHistoricalRecord(decoded), changed), "bit " + bit).toBe(0);
  }
});

function mutate({ fixture, offset, patchHex }: Mutation) {
  const wire = bytes(frames.find((frame) => frame.identity === fixture)!.hex);
  wire.set(bytes(patchHex), offset);
  return wire;
}

it.each(fixtures<Mutation & { code: HistoryErrorCode }>("invalid-records-v1"))("rejects $name", (vector) => {
  expect(() => decodeHistoricalRecord(mutate(vector))).toThrowError(expect.objectContaining({ name: "HistoryError", code: vector.code }));
});

it.each(fixtures<Mutation & { field: string; version: number }>("unsupported-versions"))("identifies unsupported $name", (vector) => {
  expect(() => decodeHistoricalRecord(mutate(vector))).toThrowError(
    expect.objectContaining({ code: "UNSUPPORTED_SCHEMA", details: { field: vector.field, version: vector.version } }),
  );
});
