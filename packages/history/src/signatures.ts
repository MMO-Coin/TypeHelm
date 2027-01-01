import { HistoryError } from "./errors.js";
import { assertWithinLimit, defaultVerificationLimits, type VerificationLimits } from "./limits.js";
import type { VerificationResult } from "./types.js";

type SignatureStatus = VerificationResult["signature"];
export interface SignedMessage {
  version: "legacy" | 0 | 1;
  signatures: Uint8Array;
  message: Uint8Array;
  accounts: Uint8Array[];
  programs: number[];
}

function malformed(): never {
  throw new HistoryError("INVALID_RECORD", "Malformed Solana transaction");
}

function unsupported(): never {
  throw new HistoryError("UNSUPPORTED_TRANSACTION_VERSION", "Unsupported Solana transaction format");
}

class Cursor {
  offset = 0;
  constructor(readonly bytes: Uint8Array) {}

  byte() {
    return this.bytes[this.offset++] ?? malformed();
  }

  take(size: number) {
    const start = this.offset;
    this.offset += size;
    if (this.offset > this.bytes.length) malformed();
    return this.bytes.subarray(start, this.offset);
  }

  // Solana compact-u16. Reject non-minimal lengths and overflowing high bits.
  length() {
    const a = this.byte();
    if (a < 128) return a;
    const b = this.byte();
    if (!b) malformed();
    if (b < 128) return (a & 127) | (b << 7);
    const c = this.byte();
    if (!c || c > 3) malformed();
    return (a & 127) | ((b & 127) << 7) | (c << 14);
  }
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function instructionsV1(cursor: Cursor, count: number, mask: number, programs: number[]) {
  if (mask > 31) unsupported();
  if ((mask & 3) === 1 || (mask & 3) === 2) malformed();
  for (let bits = mask; bits; bits >>>= 1) if (bits & 1) cursor.take(4);
  const headers = cursor.take(count * 4);
  let highest = -1;
  for (let i = 0; i < headers.length; i += 4) {
    programs.push(headers[i]!);
    for (const index of cursor.take(headers[i + 1]!)) highest = Math.max(index, highest);
    cursor.take(headers[i + 2]! | (headers[i + 3]! << 8));
  }
  return highest;
}

function lookupCount(cursor: Cursor) {
  let loaded = 0;
  for (let n = cursor.length(); n > 0; n--) {
    cursor.take(32);
    const writable = cursor.take(cursor.length());
    const readonly = cursor.take(cursor.length());
    if (!writable.length && !readonly.length) malformed();
    loaded += writable.length + readonly.length;
  }
  return loaded;
}

/** Parse the original byte ranges. No re-encoding, address-table fetch or current feature checks. */
export function parseSignedMessage(bytes: Uint8Array): SignedMessage {
  const wire = new Cursor(bytes);
  const first = wire.byte();
  if (first > 0x81) unsupported();
  const v1 = first === 0x81;
  const signers = v1 ? wire.byte() : first;
  if (!signers || signers > 12 || bytes.length > (v1 ? 4096 : 1232)) malformed();
  const signatureSize = signers * 64;
  if (bytes.length <= signatureSize) malformed();
  const signatures = v1 ? bytes.subarray(bytes.length - signatureSize) : wire.take(signatureSize);
  const message = v1 ? bytes.subarray(0, bytes.length - signatureSize) : bytes.subarray(wire.offset);
  const cursor = new Cursor(message);
  const prefix = cursor.byte();
  if (!v1 && prefix > 0x80) unsupported();
  const version = v1 ? 1 : prefix === 0x80 ? 0 : "legacy";
  if ((version === "legacy" ? prefix : cursor.byte()) !== signers) malformed();
  if (cursor.byte() >= signers) malformed();
  const readonlyUnsigned = cursor.byte();
  let mask = 0,
    count = 0;
  if (v1) {
    const config = cursor.take(4);
    mask = new DataView(config.buffer, config.byteOffset, 4).getUint32(0, true);
    cursor.take(32);
    count = cursor.byte();
    if (count > 64) malformed();
  }
  const size = v1 ? cursor.byte() : cursor.length();
  if (size < signers + readonlyUnsigned || size > (v1 ? 64 : 256)) malformed();
  const accounts: Uint8Array[] = [];
  for (let i = 0; i < size; i++) {
    const address = cursor.take(32);
    if (accounts.some((other) => sameBytes(address, other))) malformed();
    accounts.push(address);
  }
  const programs: number[] = [];
  let highest = -1,
    total = size;
  if (v1) {
    highest = instructionsV1(cursor, count, mask, programs);
  } else {
    cursor.take(32);
    for (let n = cursor.length(); n > 0; n--) {
      programs.push(cursor.byte());
      for (const index of cursor.take(cursor.length())) highest = Math.max(highest, index);
      cursor.take(cursor.length());
    }
    if (version === 0) total += lookupCount(cursor);
  }
  if (cursor.offset !== message.length || total > 256 || highest >= total || programs.some((i) => !i || i >= size)) malformed();
  return { version, signatures, message, accounts, programs };
}

// Only this small Web Crypto surface is needed. Keep DOM and Node types out of the package declarations.
interface Subtle {
  importKey(format: "raw", data: Uint8Array, algorithm: "Ed25519", extractable: false, usage: ["verify"]): Promise<unknown>;
  verify(algorithm: "Ed25519", key: unknown, signature: Uint8Array, message: Uint8Array): Promise<boolean>;
}

export async function checkSignatures(tx: SignedMessage): Promise<SignatureStatus> {
  const subtle = (globalThis as { crypto?: { subtle?: Subtle } }).crypto?.subtle;
  if (!subtle) return "unavailable";
  try {
    for (let i = 0; i < tx.signatures.length; i += 64) {
      const signature = tx.signatures.subarray(i, i + 64);
      if (!signature.some(Boolean)) return "invalid";
      const key = await subtle.importKey("raw", tx.accounts[i / 64]!, "Ed25519", false, ["verify"]);
      if ((await subtle.verify("Ed25519", key, signature, tx.message)) !== true) return "invalid";
    }
    return "valid";
  } catch (error) {
    if (error instanceof Error && error.name === "NotSupportedError") return "unsupported";
    if (error instanceof Error && error.name === "DataError") return "invalid";
    return "unavailable";
  }
}

export async function verifyTransactionSignatures(
  transactionBytes: Uint8Array,
  limits: VerificationLimits = defaultVerificationLimits,
): Promise<SignatureStatus> {
  if (!(transactionBytes instanceof Uint8Array) || !ArrayBuffer.isView(transactionBytes)) malformed();
  const length = Reflect.get(Uint8Array.prototype, "byteLength", transactionBytes);
  assertWithinLimit("maxRecordBytes", length, limits);
  try {
    return await checkSignatures(parseSignedMessage(new Uint8Array(transactionBytes)));
  } catch (error) {
    if (error instanceof HistoryError && error.code === "UNSUPPORTED_TRANSACTION_VERSION") return "unsupported";
    if (error instanceof HistoryError && error.code === "INVALID_RECORD") return "invalid";
    throw error;
  }
}
