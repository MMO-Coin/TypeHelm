import { describe, expect, it } from "vitest";
import {
  compareRecordIdentity,
  compareTransactionId,
  createRecordIdentity,
  createTransactionId,
  encodeRecordIdentity,
  equalRecordIdentity,
  equalTransactionId,
  HistoryError,
  resolveVerificationLimits,
  validateRecordIdentity,
  validateTransactionId,
  type CanonicalRecordId,
  type HistoricalTransactionId,
} from "../src/index.js";

const zeros = "1".repeat(32);
const one = "1".repeat(31) + "2";
const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const tx: HistoricalTransactionId = { transactionVersion: 0, scheme: "ed25519", bytes: new Uint8Array(64).fill(4) };
const record: CanonicalRecordId = {
  identityVersion: 1,
  genesisHash,
  programId: zeros,
  slot: 88n,
  blockHash: one,
  transactionIndex: 3,
  transactionId: tx,
  instructionPath: [2, 1],
};

describe("transaction identifier envelopes", () => {
  it.each(["legacy", 0, 1, 2, 0xffff_ffff] as const)("keeps version %s distinct", (transactionVersion) => {
    const id = createTransactionId({ ...tx, transactionVersion });
    validateTransactionId(id);
    expect(id.transactionVersion).toBe(transactionVersion);
    expect(equalTransactionId(id, tx)).toBe(transactionVersion === 0);
  });

  it("preserves an opaque future scheme and every byte in a subarray", () => {
    const source = new Uint8Array(3002).fill(7);
    const id = createTransactionId({ transactionVersion: 77, scheme: "example.v2-id", bytes: source.subarray(1, 3001) });
    source.fill(8);
    id.bytes.fill(9);
    expect(id.bytes).toEqual(new Uint8Array(3000).fill(7));
    expect(Object.isFrozen(id)).toBe(true);
    expect(equalTransactionId(id, structuredClone(id))).toBe(true);
  });

  it.each(["", "Ed25519", "a b", "id\n", "id\u0000", "ä", "a..b", "id-", "a".repeat(65), null])("rejects ambiguous scheme %#", (scheme) => {
    expect(() => validateTransactionId({ ...tx, scheme })).toThrowError(expect.objectContaining({ code: "INVALID_IDENTITY" }));
  });

  it.each(["0", "v0", -1, -0, 0.5, 0x1_0000_0000, NaN, Infinity, undefined, 1n])("rejects malformed transaction version %#", (transactionVersion) => {
    expect(() => validateTransactionId({ ...tx, transactionVersion })).toThrow(HistoryError);
  });

  it("applies the caller's limits to both new and previously created IDs", () => {
    const small = resolveVerificationLimits({ maxIdentifierBytes: 63 });
    const id = createRecordIdentity(record);
    for (const check of [
      () => createTransactionId(tx, small),
      () => validateTransactionId(id.transactionId, small),
      () => createRecordIdentity(id, small),
      () => compareRecordIdentity(id, id, small),
      () => encodeRecordIdentity(id, small),
    ])
      expect(check).toThrowError(expect.objectContaining({ code: "LIMIT_EXCEEDED" }));
    const max = resolveVerificationLimits({ maxIdentifierBytes: 65536 });
    const bytes = new Uint8Array(65536);
    expect(() => createTransactionId({ ...tx, bytes }, max)).toThrow(HistoryError);
    expect(createTransactionId({ ...tx, bytes: bytes.subarray(1) }, max).bytes.length).toBe(65535);
  });

  it("sorts by version, scheme and unsigned bytes with shorter prefixes first", () => {
    const ids = [
      { ...tx, transactionVersion: "legacy" as const },
      tx,
      { ...tx, scheme: "example", bytes: Uint8Array.of(0) },
      { ...tx, scheme: "example", bytes: Uint8Array.of(0, 255) },
      { ...tx, scheme: "example", bytes: Uint8Array.of(1) },
      { ...tx, transactionVersion: 2 },
      { ...tx, transactionVersion: 10 },
    ];
    expect([...ids].reverse().sort(compareTransactionId)).toEqual(ids);
  });

  it("rejects a byte view with a shadowed size before copying it", () => {
    const bytes = Object.defineProperties(new Uint8Array(5000), { length: { value: 1 }, byteLength: { value: 1 } });
    expect(() => createTransactionId({ ...tx, bytes })).toThrow(HistoryError);
  });
});

describe("record identity v1", () => {
  it("defaults new records to v1 but requires the version when validating imported records", () => {
    const { identityVersion, ...input } = record;
    expect(createRecordIdentity(input).identityVersion).toBe(identityVersion);
    expect(() => validateRecordIdentity(input)).toThrow(HistoryError);
    expect(() => createRecordIdentity({ ...record, identityVersion: 2 })).toThrowError(
      expect.objectContaining({ code: "UNSUPPORTED_SCHEMA", details: { field: "identityVersion", version: 2 } }),
    );
  });

  it("keeps an immutable snapshot independent of metadata, input views and returned bytes", () => {
    const bytes = Buffer.from(tx.bytes);
    const input = {
      ...record,
      instructionPath: [2, 1],
      transactionId: { ...tx, bytes },
      compression: "none",
      observer: "a",
      position: 1,
      databaseId: "x",
    };
    const id = createRecordIdentity(input);
    const repacked = { ...input, compression: "zstd", observer: "b", position: 999, databaseId: "y" };
    const other = createRecordIdentity(repacked);
    input.instructionPath[0] = 99;
    input.transactionId.scheme = "different";
    bytes.fill(0);
    id.transactionId.bytes.fill(0);
    encodeRecordIdentity(id).fill(0);
    expect(Object.isFrozen(id)).toBe(true);
    expect(Object.isFrozen(id.instructionPath)).toBe(true);
    expect(id).toEqual(record);
    expect(equalRecordIdentity(id, other)).toBe(true);
    expect(encodeRecordIdentity(id)).toEqual(encodeRecordIdentity(record));
  });

  it.each([
    { identityVersion: 0 },
    { slot: 88 },
    { slot: -1n },
    { slot: 1n << 64n },
    { transactionIndex: -1 },
    { transactionIndex: 2 ** 32 },
    { transactionId: null },
    { transactionId: { ...tx, bytes: new Uint8Array() } },
    { instructionPath: undefined },
    { instructionPath: [1, -1] },
    { instructionPath: [0.5] },
    { instructionPath: [2 ** 32] },
    { instructionPath: Array(1) },
    { instructionPath: Array(65).fill(0) },
    { eventOrdinal: undefined },
    { eventOrdinal: -1 },
    { eventOrdinal: null },
    { eventOrdinal: 2 ** 32 },
    { eventOrdinal: 0, instructionPath: [] },
  ])("rejects malformed record fields %#", (change) => {
    expect(() => validateRecordIdentity({ ...record, ...change })).toThrowError(expect.objectContaining({ code: "INVALID_IDENTITY" }));
  });

  it.each(["genesisHash", "programId", "blockHash"])("requires a 32-byte Base58 %s", (name) => {
    for (const value of ["", null, zeros + "1", "0".repeat(32), "z".repeat(44), "2".repeat(32), " " + genesisHash, genesisHash + "\n"]) {
      expect(() => validateRecordIdentity({ ...record, [name]: value })).toThrowError(
        expect.objectContaining({ code: "INVALID_IDENTITY", details: { field: name } }),
      );
    }
  });

  it("checks both comparison operands even when their scopes differ", () => {
    expect(() => compareRecordIdentity(record, { ...record, programId: one, slot: -1n })).toThrow(HistoryError);
    expect(() => validateRecordIdentity(Object.create(record))).toThrow(HistoryError);
    expect(() => validateRecordIdentity(Object.assign(Object.create({ eventOrdinal: 0 }), record))).toThrow(HistoryError);
    const accessor = Object.defineProperty({ ...record }, "slot", {
      get: () => {
        throw new Error("getter ran");
      },
    });
    expect(() => validateRecordIdentity(accessor)).toThrow(HistoryError);
  });

  it("accepts the exact u64 and u32 boundaries without precision loss", () => {
    const id = createRecordIdentity({
      ...record,
      slot: (1n << 64n) - 1n,
      transactionIndex: 0xffff_ffff,
      instructionPath: Array(64).fill(0xffff_ffff),
      eventOrdinal: 0xffff_ffff,
    });
    expect(compareRecordIdentity(id, { ...id, slot: id.slot - 1n })).toBe(1);
    expect(compareRecordIdentity(id, { ...id, eventOrdinal: 0xffff_fffe })).toBe(1);
  });

  it("checks the complete encoded key against the record budget", () => {
    const small = resolveVerificationLimits({ maxIdentifierBytes: 64, maxRecordBytes: 128 });
    expect(() => encodeRecordIdentity(record, small)).toThrowError(expect.objectContaining({ code: "LIMIT_EXCEEDED" }));
  });

  it("compares all identifier bytes and preserves their length in the record key", () => {
    const ids = [Uint8Array.of(2), Uint8Array.of(2, 0), Uint8Array.of(2, 1)].map((bytes) => ({
      ...record,
      transactionId: { ...tx, bytes },
    }));
    expect([...ids].reverse().sort(compareRecordIdentity)).toEqual(ids);
    const keys = ids.map((id) => Buffer.from(encodeRecordIdentity(id)).toString("hex"));
    expect(new Set(keys).size).toBe(3);
  });

  it("matches an independent byte vector with explicit little-endian fields", () => {
    const id = {
      ...record,
      genesisHash: zeros,
      slot: 0x0102030405060708n,
      transactionIndex: 0x11223344,
      transactionId: { transactionVersion: 1, scheme: "test", bytes: Uint8Array.of(0, 255) },
      instructionPath: [2, 256],
      eventOrdinal: 0,
    };
    const prefix = "5448494401" + "20" + "31".repeat(32) + "20" + "31".repeat(32) + "0807060504030201" + "20" + "31".repeat(31) + "32" + "44332211";
    const schemeAndBytes = "0474657374" + "020000ff";
    expect(Buffer.from(encodeRecordIdentity(id)).toString("hex")).toBe(prefix + "0101000000" + schemeAndBytes + "0202000000000100000100000000");
    const whole = {
      ...record,
      genesisHash: zeros,
      slot: id.slot,
      transactionIndex: id.transactionIndex,
      instructionPath: [],
      transactionId: { ...id.transactionId, transactionVersion: "legacy" as const },
    };
    expect(Buffer.from(encodeRecordIdentity(whole)).toString("hex")).toBe(prefix + "00" + schemeAndBytes + "0000");
  });

  it("sorts shuffled scopes, slots, forks, transaction indices, IDs, paths and events in a total order", () => {
    const base = { ...record, instructionPath: [] };
    const ordered = [
      { ...base, genesisHash: zeros },
      { ...base, slot: 2n },
      { ...base, blockHash: zeros },
      { ...base, transactionIndex: 2 },
      { ...base, transactionId: { ...tx, transactionVersion: "legacy" as const } },
      base,
      { ...base, instructionPath: [2] },
      { ...base, instructionPath: [2], eventOrdinal: 0 },
      { ...base, instructionPath: [2], eventOrdinal: 2 },
      { ...base, instructionPath: [2], eventOrdinal: 10 },
      record,
      { ...base, instructionPath: [2, 2] },
      { ...base, instructionPath: [10] },
      { ...base, transactionId: { ...tx, scheme: "z" } },
      { ...base, transactionIndex: 10 },
      { ...base, slot: 100n },
      { ...base, programId: one },
    ].map((value) => createRecordIdentity(value));
    const keys = ordered.map((id) => Buffer.from(encodeRecordIdentity(id)).toString("hex"));
    expect(new Set(keys).size).toBe(ordered.length);
    for (const [i, a] of ordered.entries()) {
      for (const [j, b] of ordered.entries()) {
        expect(compareRecordIdentity(a, b)).toBe(Math.sign(i - j));
        expect(equalRecordIdentity(a, b)).toBe(i === j);
      }
    }
    const shuffled = ordered.map((_, i) => ordered[(i * 7) % ordered.length]!);
    expect(shuffled.sort(compareRecordIdentity)).toEqual(ordered);
  });
});
