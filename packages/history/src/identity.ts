import { HistoryError } from "./errors.js";
import { assertIdentifierBytes, assertWithinLimit, type VerificationLimits } from "./limits.js";
import type { CanonicalRecordId, HistoricalTransactionId } from "./types.js";

const base58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const maxU32 = 0xffff_ffff;
const maxSlot = 0xffff_ffff_ffff_ffffn;
const identityVersion = 1;

export type RecordIdentityInput = Omit<CanonicalRecordId, "identityVersion"> & { readonly identityVersion?: number };

function invalid(field: string): never {
  throw new HistoryError("INVALID_IDENTITY", "Invalid historical identity field: " + field, { field });
}

// Read data properties only. A missing field must not fall back to a prototype.
function field(input: unknown, key: string): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) invalid(key);
  const property = Object.getOwnPropertyDescriptor(input, key);
  if (!property || !("value" in property)) invalid(key);
  return property.value;
}

function u32(value: unknown, key: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > maxU32 || Object.is(value, -0)) invalid(key);
  return value;
}

// Each leading '1' represents one zero byte. Check the exact decoded width
// without accepting padded aliases or depending on a wallet or RPC client.
/** Internal shared width check for identity and manifest fields. */
export function isHash32(text: unknown): text is string {
  if (typeof text !== "string" || text.length < 32 || text.length > 44) return false;
  let zeros = 0;
  while (text[zeros] === "1") zeros++;
  let value = 0n;
  for (let i = zeros; i < text.length; i++) {
    const digit = base58.indexOf(text[i]!);
    if (digit < 0) return false;
    value = value * 58n + BigInt(digit);
  }
  const width = value === 0n ? 0 : Math.ceil(value.toString(16).length / 2);
  return zeros + width === 32;
}

function hash32(input: unknown, key: string): string {
  const text = field(input, key);
  if (!isHash32(text)) invalid(key);
  return text;
}

/** The input has already passed the canonical 32-byte Base58 width check. */
export function addressBytes(address: string): Uint8Array {
  let value = 0n;
  for (const digit of address) value = value * 58n + BigInt(base58.indexOf(digit));
  const bytes = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    bytes[i] = Number(value & 255n);
    value >>= 8n;
  }
  return bytes;
}

// Only instances created here have private backing bytes. Their public getter
// returns a copy, while sorting can read the original without allocating copies.
const transactionBytes = new WeakMap<HistoricalTransactionId, Uint8Array>();
const records = new WeakSet<CanonicalRecordId>();

function readTransactionId(input: unknown, limits?: VerificationLimits): HistoricalTransactionId {
  const id = input as HistoricalTransactionId;
  const saved = transactionBytes.get(id);
  if (saved) {
    assertIdentifierBytes(saved, limits);
    return id;
  }
  const version = field(input, "transactionVersion");
  const transactionVersion = version === "legacy" ? version : u32(version, "transactionVersion");
  const scheme = field(input, "scheme");
  if (typeof scheme !== "string" || scheme.length > 64 || !/^[a-z][a-z0-9]*([.-][a-z0-9]+)*$/.test(scheme)) invalid("scheme");
  const bytes = field(input, "bytes");
  assertIdentifierBytes(bytes, limits);
  // A shadowed length must never change the key or bypass the allocation cap.
  const length = Reflect.get(Uint8Array.prototype, "length", bytes);
  if (length !== bytes.length || length !== bytes.byteLength || length > 0xffff) invalid("bytes");
  return { transactionVersion, scheme, bytes };
}

/** Validate the envelope only. Future versions and schemes are opaque to this layer. */
export function validateTransactionId(input: unknown, limits?: VerificationLimits): asserts input is HistoricalTransactionId {
  readTransactionId(input, limits);
}

export function createTransactionId(input: HistoricalTransactionId, limits?: VerificationLimits): HistoricalTransactionId {
  const tx = readTransactionId(input, limits);
  if (transactionBytes.has(tx)) return tx;
  const bytes = new Uint8Array(tx.bytes);
  const id = Object.freeze({
    transactionVersion: tx.transactionVersion,
    scheme: tx.scheme,
    get bytes() {
      return bytes.slice();
    },
  });
  transactionBytes.set(id, bytes);
  return id;
}

function readRecord(input: unknown, limits?: VerificationLimits, defaultVersion = false): CanonicalRecordId {
  const record = input as CanonicalRecordId;
  if (records.has(record)) {
    validateTransactionId(record.transactionId, limits);
    return record;
  }
  const useDefault = defaultVersion && input !== null && typeof input === "object" && !("identityVersion" in input);
  const version = useDefault ? identityVersion : u32(field(input, "identityVersion"), "identityVersion");
  if (version === 0) invalid("identityVersion");
  if (version !== identityVersion) {
    throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported historical identity version", { field: "identityVersion", version });
  }
  const genesisHash = hash32(input, "genesisHash");
  const programId = hash32(input, "programId");
  const slot = field(input, "slot");
  if (typeof slot !== "bigint" || slot < 0n || slot > maxSlot) invalid("slot");
  const blockHash = hash32(input, "blockHash");
  const transactionIndex = u32(field(input, "transactionIndex"), "transactionIndex");
  const transactionId = readTransactionId(field(input, "transactionId"), limits);
  const path = field(input, "instructionPath");
  if (!Array.isArray(path) || path.length > 64) invalid("instructionPath");
  const instructionPath: number[] = [];
  for (let i = 0; i < path.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(path, i);
    if (!entry || !("value" in entry)) invalid("instructionPath");
    instructionPath.push(u32(entry.value, "instructionPath"));
  }
  const result = { identityVersion, genesisHash, programId, slot, blockHash, transactionIndex, transactionId, instructionPath };
  if (!("eventOrdinal" in record)) return result;
  if (!instructionPath.length) invalid("eventOrdinal");
  return { ...result, eventOrdinal: u32(field(input, "eventOrdinal"), "eventOrdinal") };
}

/** Imported identities must carry an explicit version. */
export function validateRecordIdentity(input: unknown, limits?: VerificationLimits): asserts input is CanonicalRecordId {
  readRecord(input, limits);
}

/** Take a stable snapshot of identity fields only. */
export function createRecordIdentity(input: RecordIdentityInput, limits?: VerificationLimits): CanonicalRecordId {
  const record = readRecord(input, limits, true);
  if (records.has(record)) return record;
  const id = Object.freeze({
    ...record,
    transactionId: createTransactionId(record.transactionId, limits),
    instructionPath: Object.freeze(record.instructionPath),
  });
  records.add(id);
  return id;
}

function compare(a: bigint | number | string, b: bigint | number | string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sequence(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const size = Math.min(a.length, b.length);
  for (let i = 0; i < size; i++) {
    if (a[i] !== b[i]) return compare(a[i]!, b[i]!);
  }
  return compare(a.length, b.length);
}

function compareTransactions(a: HistoricalTransactionId, b: HistoricalTransactionId): number {
  return (
    compare(a.transactionVersion === "legacy" ? -1 : a.transactionVersion, b.transactionVersion === "legacy" ? -1 : b.transactionVersion) ||
    compare(a.scheme, b.scheme) ||
    sequence(transactionBytes.get(a) ?? a.bytes, transactionBytes.get(b) ?? b.bytes)
  );
}

export function compareTransactionId(a: HistoricalTransactionId, b: HistoricalTransactionId, limits?: VerificationLimits): number {
  return compareTransactions(readTransactionId(a, limits), readTransactionId(b, limits));
}

export function equalTransactionId(a: HistoricalTransactionId, b: HistoricalTransactionId, limits?: VerificationLimits): boolean {
  return compareTransactionId(a, b, limits) === 0;
}

/** Scope first, then block order, transaction order and the instruction tree. */
export function compareRecordIdentity(left: CanonicalRecordId, right: CanonicalRecordId, limits?: VerificationLimits): number {
  const a = readRecord(left, limits);
  const b = readRecord(right, limits);
  return (
    compare(a.genesisHash, b.genesisHash) ||
    compare(a.programId, b.programId) ||
    compare(a.slot, b.slot) ||
    compare(a.blockHash, b.blockHash) ||
    compare(a.transactionIndex, b.transactionIndex) ||
    compareTransactions(a.transactionId, b.transactionId) ||
    sequence(a.instructionPath, b.instructionPath) ||
    compare(a.eventOrdinal ?? -1, b.eventOrdinal ?? -1)
  );
}

export function equalRecordIdentity(a: CanonicalRecordId, b: CanonicalRecordId, limits?: VerificationLimits): boolean {
  return compareRecordIdentity(a, b, limits) === 0;
}

/** THID v1. Lengths and presence tags make variable fields unambiguous.
 * The little-endian bytes are an identity key. Sort with compareRecordIdentity. */
export function encodeRecordIdentity(input: CanonicalRecordId, limits?: VerificationLimits): Uint8Array {
  const id = readRecord(input, limits);
  const tx = id.transactionId;
  const bytes = transactionBytes.get(tx) ?? tx.bytes;
  const textBytes = 4 + id.genesisHash.length + id.programId.length + id.blockHash.length + tx.scheme.length;
  const txBytes = (tx.transactionVersion === "legacy" ? 1 : 5) + 2 + bytes.length;
  const pathBytes = 1 + id.instructionPath.length * 4 + (id.eventOrdinal === undefined ? 1 : 5);
  const size = 5 + textBytes + 8 + 4 + txBytes + pathBytes;
  assertWithinLimit("maxRecordBytes", size, limits);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([0x54, 0x48, 0x49, 0x44, id.identityVersion]);
  let offset = 5;
  function ascii(value: string) {
    out[offset++] = value.length;
    for (let i = 0; i < value.length; i++) out[offset++] = value.charCodeAt(i);
  }
  function writeU32(value: number) {
    view.setUint32(offset, value, true);
    offset += 4;
  }
  ascii(id.genesisHash);
  ascii(id.programId);
  view.setBigUint64(offset, id.slot, true);
  offset += 8;
  ascii(id.blockHash);
  writeU32(id.transactionIndex);
  out[offset++] = tx.transactionVersion === "legacy" ? 0 : 1;
  if (tx.transactionVersion !== "legacy") writeU32(tx.transactionVersion);
  ascii(tx.scheme);
  view.setUint16(offset, bytes.length, true);
  offset += 2;
  out.set(bytes, offset);
  offset += bytes.length;
  out[offset++] = id.instructionPath.length;
  for (const index of id.instructionPath) writeU32(index);
  out[offset++] = id.eventOrdinal === undefined ? 0 : 1;
  if (id.eventOrdinal !== undefined) writeU32(id.eventOrdinal);
  return out;
}
