import { HistoryError } from "./errors.js";
import { createRecordIdentity, encodeRecordIdentity } from "./identity.js";
import { assertWithinLimit, type VerificationLimits } from "./limits.js";
import type { CanonicalRecordId, HistoricalRecord } from "./types.js";

const recordMagic = 0x54485243; // THRC
const identityMagic = 0x54484944; // THID
const recordVersion = 1;
const identityVersion = 1;
type FormatError = "INVALID_RECORD" | "INVALID_IDENTITY";

function invalid(field: string, code: FormatError = "INVALID_RECORD"): never {
  throw new HistoryError(code, "Invalid canonical field: " + field, { field });
}

function checkVersion(version: unknown, field: "schemaVersion" | "identityVersion"): void {
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > 255) {
    invalid(field, field === "identityVersion" ? "INVALID_IDENTITY" : "INVALID_RECORD");
  }
  const supported = field === "identityVersion" ? identityVersion : recordVersion;
  if (version !== supported) throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported " + field, { field, version });
}

function checkSize(size: number, limits?: VerificationLimits) {
  assertWithinLimit("maxRecordBytes", size, limits);
  if (size > 0xffff_ffff) invalid("recordLength");
}

// Use the actual view range, including for Node buffers and nonzero byte offsets.
// A plain view also avoids Buffer.slice() aliasing the input when we copy a field.
export function byteView(input: unknown, field: string, code: FormatError = "INVALID_RECORD"): Uint8Array {
  if (!ArrayBuffer.isView(input) || !(input instanceof Uint8Array)) invalid(field, code);
  if (Object.hasOwn(input, "length") || Object.hasOwn(input, "byteLength")) invalid(field, code);
  const length = Reflect.get(Uint8Array.prototype, "length", input);
  try {
    return new Uint8Array(Reflect.get(Uint8Array.prototype, "buffer", input), Reflect.get(Uint8Array.prototype, "byteOffset", input), length);
  } catch {
    invalid(field, code);
  }
}

function own(record: HistoricalRecord, key: keyof HistoricalRecord): unknown {
  const entry = Object.getOwnPropertyDescriptor(record, key);
  if (!entry || !("value" in entry)) invalid(key);
  return entry.value;
}

function recordParts(record: HistoricalRecord, limits?: VerificationLimits) {
  if (!record || typeof record !== "object" || Array.isArray(record)) invalid("record");
  checkVersion(own(record, "schemaVersion"), "schemaVersion");
  const tx = byteView(own(record, "transactionBytes"), "transactionBytes");
  if (!tx.length) invalid("transactionBytes");
  const metadata = "executionMetadataBytes" in record ? byteView(own(record, "executionMetadataBytes"), "executionMetadataBytes") : undefined;
  // Magic, version, two u32 lengths, metadata presence and optional u32 length.
  const envelope = 4 + 1 + 4 + 4 + 1 + tx.length + (metadata ? 4 + metadata.length : 0);
  checkSize(envelope, limits);
  const identity = encodeRecordIdentity(own(record, "identity") as CanonicalRecordId, limits);
  const size = envelope + identity.length;
  checkSize(size, limits);
  return { identity, tx, metadata, size };
}

/** Encode one v1 record. The payloads are opaque original bytes. */
export function encodeHistoricalRecord(record: HistoricalRecord, limits?: VerificationLimits): Uint8Array {
  const { identity, tx, metadata, size } = recordParts(record, limits);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, recordMagic, false);
  out[4] = recordVersion;
  let offset = 5;
  function write(bytes: Uint8Array) {
    view.setUint32(offset, bytes.length, true);
    offset += 4;
    out.set(bytes, offset);
    offset += bytes.length;
  }
  write(identity);
  write(tx);
  out[offset++] = metadata ? 1 : 0;
  if (metadata) write(metadata);
  return out;
}

/** Each reader is confined to exactly one frame. Check before advancing or slicing. */
class Reader {
  private readonly view: DataView;
  private offset = 0;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly code: FormatError,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  }

  private take(size: number, field: string) {
    if (size > this.bytes.length - this.offset) invalid(field, this.code);
    const start = this.offset;
    this.offset += size;
    return start;
  }

  header(magic: number, field: "schemaVersion" | "identityVersion") {
    if (this.view.getUint32(this.take(4, "magic"), false) !== magic) invalid("magic", this.code);
    checkVersion(this.u8(field), field);
  }

  u8(field: string) {
    return this.view.getUint8(this.take(1, field));
  }

  u16(field: string) {
    return this.view.getUint16(this.take(2, field), true);
  }

  u32(field: string) {
    return this.view.getUint32(this.take(4, field), true);
  }

  u64(field: string) {
    return this.view.getBigUint64(this.take(8, field), true);
  }

  present(field: string) {
    const tag = this.u8(field);
    if (tag > 1) invalid(field, this.code);
    return tag === 1;
  }

  span(size: number, field: string) {
    const start = this.take(size, field);
    return this.bytes.subarray(start, this.offset);
  }

  ascii(field: string) {
    const bytes = this.span(this.u8(field), field);
    // All v1 text fields have ASCII-only alphabets checked by createRecordIdentity.
    return String.fromCharCode(...bytes);
  }

  end() {
    if (this.offset !== this.bytes.length) invalid("trailingBytes", this.code);
  }
}

/** Decode the existing THID key independently of the record envelope. */
export function decodeRecordIdentity(input: Uint8Array, limits?: VerificationLimits): CanonicalRecordId {
  const bytes = byteView(input, "identity", "INVALID_IDENTITY");
  checkSize(bytes.length, limits);
  const reader = new Reader(bytes, "INVALID_IDENTITY");
  reader.header(identityMagic, "identityVersion");
  const genesisHash = reader.ascii("genesisHash");
  const programId = reader.ascii("programId");
  const slot = reader.u64("slot");
  const blockHash = reader.ascii("blockHash");
  const transactionIndex = reader.u32("transactionIndex");
  const transactionVersion = reader.present("transactionVersion") ? reader.u32("transactionVersion") : "legacy";
  const scheme = reader.ascii("scheme");
  const length = reader.u16("bytes");
  assertWithinLimit("maxIdentifierBytes", length, limits);
  const idBytes = reader.span(length, "bytes");
  const count = reader.u8("instructionPath");
  if (count > 64) invalid("instructionPath", "INVALID_IDENTITY");
  const instructionPath = Array.from({ length: count }, () => reader.u32("instructionPath"));
  const event = reader.present("eventOrdinal") ? { eventOrdinal: reader.u32("eventOrdinal") } : {};
  reader.end();
  return createRecordIdentity(
    {
      identityVersion,
      genesisHash,
      programId,
      slot,
      blockHash,
      transactionIndex,
      transactionId: { transactionVersion, scheme, bytes: idBytes },
      instructionPath,
      ...event,
    },
    limits,
  );
}

// Both the complete-frame decoder and the incremental reader use the same
// magic, version and little-endian identity length checks.
export function recordHeader(bytes: Uint8Array) {
  const reader = new Reader(bytes, "INVALID_RECORD");
  reader.header(recordMagic, "schemaVersion");
  return { reader, identityLength: reader.u32("identity") };
}

function frameParts(input: Uint8Array, limits?: VerificationLimits) {
  const bytes = byteView(input, "record");
  checkSize(bytes.length, limits);
  const { reader, identityLength } = recordHeader(bytes);
  const identityBytes = reader.span(identityLength, "identity");
  const tx = reader.span(reader.u32("transactionBytes"), "transactionBytes");
  if (!tx.length) invalid("transactionBytes");
  const metadata = reader.present("executionMetadataBytes") ? reader.span(reader.u32("executionMetadataBytes"), "executionMetadataBytes") : undefined;
  reader.end();
  return { identity: identityBytes, tx, metadata, size: bytes.length };
}

/** Snapshot the exact bytes before asynchronous hashing. */
export function canonicalFrame(input: HistoricalRecord | Uint8Array, limits: VerificationLimits) {
  if (!(input instanceof Uint8Array)) return encodeHistoricalRecord(input, limits);
  const bytes = byteView(input, "record");
  checkSize(bytes.length, limits);
  return bytes.slice();
}

export function frameIdentity(frame: Uint8Array, limits: VerificationLimits) {
  return decodeRecordIdentity(frameParts(frame, limits).identity, limits);
}

/** Count the whole THRC frame, but retain only what the verifier uses. */
export function verificationInput(input: HistoricalRecord | Uint8Array, limits: VerificationLimits, ownedFrame = false) {
  const { identity, tx, size } = input instanceof Uint8Array ? frameParts(input, limits) : recordParts(input, limits);
  const record: HistoricalRecord = {
    schemaVersion: recordVersion,
    identity: decodeRecordIdentity(identity, limits),
    transactionBytes: ownedFrame ? tx : tx.slice(),
  };
  return { record, byteLength: size };
}

/** Read exactly one record. Copy payloads only once the complete frame is valid. */
export function decodeHistoricalRecord(input: Uint8Array, limits?: VerificationLimits): HistoricalRecord {
  const { identity: identityBytes, tx, metadata } = frameParts(input, limits);
  const identity = decodeRecordIdentity(identityBytes, limits);
  return Object.freeze({
    schemaVersion: recordVersion,
    identity,
    transactionBytes: tx.slice(),
    ...(metadata ? { executionMetadataBytes: metadata.slice() } : {}),
  });
}
