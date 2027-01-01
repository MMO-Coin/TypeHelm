import { HistoryError } from "./errors.js";
import { createTransactionId, isHash32 } from "./identity.js";
import { assertWithinLimit, type VerificationLimits } from "./limits.js";
import type { HistoricalTransactionId, VerificationResult } from "./types.js";

export interface HistoricalBlockTransaction {
  readonly transactionIndex: number;
  readonly transactionId: HistoricalTransactionId;
  readonly transactionBytes: Uint8Array;
  /** Unverified provider metadata. Null means the provider had none. */
  readonly meta: Readonly<Record<string, unknown>> | null;
}

export interface FinalizedBlock {
  readonly slot: bigint;
  readonly blockHash: string;
  readonly parentSlot: bigint | null;
  /** Null at genesis or when the provider reports a cleaned-up parent. */
  readonly previousBlockhash: string | null;
  readonly transactions: readonly HistoricalBlockTransaction[];
}

type Execution = VerificationResult["execution"];
const executions = new WeakMap<HistoricalBlockTransaction, Execution>();
const inconsistent = new WeakSet<HistoricalBlockTransaction>();
const wireSizes = new WeakMap<FinalizedBlock, number>();

export function blockWireSize(block: FinalizedBlock) {
  return wireSizes.get(block)!;
}

export function inconsistentExecution(transaction: HistoricalBlockTransaction) {
  return inconsistent.has(transaction);
}

export function executionOf(transaction: HistoricalBlockTransaction): Execution {
  return executions.get(transaction) ?? "unknown";
}

// Snapshot the execution outcome at ingestion. The original metadata stays
// available to callers, but later edits to that object cannot change evidence.
function outcome(transaction: HistoricalBlockTransaction): Execution {
  const { meta } = transaction;
  if (!meta) return "unknown";
  const err = Object.getOwnPropertyDescriptor(meta, "err")?.value;
  const status = Object.getOwnPropertyDescriptor(meta, "status");
  if (status) {
    const value = status.value;
    if (!value || typeof value !== "object" || Array.isArray(value)) return "unknown";
    const ok = Object.getOwnPropertyDescriptor(value, "Ok");
    const failed = Object.getOwnPropertyDescriptor(value, "Err");
    if ((err === null && failed?.value != null) || (err != null && ok?.value === null)) inconsistent.add(transaction);
    if (err === null ? ok?.value !== null || failed : ok || failed?.value == null) return "unknown";
  }
  if (err === null) return "successful";
  if ((typeof err === "string" && err.length > 0) || (err && typeof err === "object" && !Array.isArray(err) && Object.keys(err).length > 0)) return "failed";
  return "unknown";
}

function invalid(field: string, slot?: bigint): never {
  throw new HistoryError("INVALID_RECORD", "Invalid historical RPC field: " + field, slot === undefined ? { field } : { field, slot });
}

export function rpcSlot(value: unknown, field: string): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value)) value = BigInt(value);
  if (typeof value !== "bigint" || value < 0n || value >= 1n << 64n) invalid(field);
  return value;
}

function field(value: unknown, key: string | number, slot: bigint): unknown {
  if (!value || typeof value !== "object") invalid(String(key), slot);
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !("value" in descriptor)) invalid(String(key), slot);
  return descriptor.value;
}

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Reject whitespace, misplaced padding and nonzero unused bits. Check both
// budgets before allocating the decoded payload, even for a malformed tuple.
function decode(value: unknown, slot: bigint, used: number, limits: VerificationLimits): Uint8Array {
  if (!Array.isArray(value) || value.length !== 2 || field(value, 1, slot) !== "base64") invalid("transaction", slot);
  const encoded = field(value, 0, slot);
  if (typeof encoded !== "string" || !encoded.length || encoded.length % 4) invalid("base64", slot);
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  const size = (encoded.length / 4) * 3 - padding;
  assertWithinLimit("maxRecordBytes", size, limits);
  assertWithinLimit("maxInFlightBytes", used + size, limits);
  const bytes = new Uint8Array(size);
  let bits = 0,
    buffer = 0,
    offset = 0;
  for (let i = 0; i < encoded.length - padding; i++) {
    const digit = alphabet.indexOf(encoded[i]!);
    if (digit < 0) invalid("base64", slot);
    buffer = (buffer << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[offset++] = buffer >>> bits;
      buffer &= (1 << bits) - 1;
    }
  }
  if (buffer !== 0) invalid("base64", slot);
  return bytes;
}

// Read only the signature envelope. The message and execution evidence
// still require separate verification.
function identifier(bytes: Uint8Array, version: unknown, slot: bigint, maxVersion: 0 | 1, limits: VerificationLimits) {
  if (typeof version === "number" && Number.isSafeInteger(version) && version > maxVersion)
    throw new HistoryError("UNSUPPORTED_TRANSACTION_VERSION", "Transaction exceeds reader version", { version, allowed: maxVersion, slot });
  if ((version !== "legacy" && version !== 0 && version !== 1) || Object.is(version, -0)) invalid("version", slot);
  let start: number;
  if (version === 1) {
    // Version 1 carries signatures after the message.
    const count = bytes[1];
    // Version, header, config mask, lifetime, instruction and account counts.
    const staticOffset = 1 + 3 + 4 + 32 + 1 + 1;
    const accounts = bytes[staticOffset - 1];
    if (bytes[0] !== 0x81 || !count || !accounts || accounts < count) invalid("transaction", slot);
    start = bytes.length - count * 64;
    if (start < staticOffset + accounts * 32) invalid("transaction", slot);
  } else {
    const count = bytes[0]!;
    const message = 1 + count * 64;
    const header = version === 0 ? message + 1 : message;
    if (!count || count >= 128 || (version === 0 && bytes[message] !== 0x80) || bytes[header] !== count) invalid("transaction", slot);
    // A short-u16 static account count cannot exceed 256 account indexes.
    let accounts = bytes[header + 3];
    let staticOffset = header + 4;
    if (!accounts) invalid("transaction", slot);
    if (accounts >= 128) {
      const high = bytes[staticOffset++];
      if (!high || high > 2) invalid("transaction", slot);
      accounts = (accounts & 127) + high * 128;
    }
    const minimumEnd = staticOffset + accounts * 32 + 32 + 1 + (version === 0 ? 1 : 0);
    if (accounts < count || accounts > 256 || bytes.length < minimumEnd) invalid("transaction", slot);
    start = 1;
  }
  return createTransactionId({ transactionVersion: version, scheme: "ed25519", bytes: bytes.subarray(start, start + 64) }, limits);
}

export function ingestBlock(input: unknown, slot: bigint, maxVersion: 0 | 1, limits: VerificationLimits): FinalizedBlock {
  if (Array.isArray(input)) invalid("block", slot);
  const blockHash = field(input, "blockhash", slot);
  const previous = field(input, "previousBlockhash", slot);
  const parent = rpcSlot(field(input, "parentSlot", slot), "parentSlot");
  if (!isHash32(blockHash)) invalid("blockhash", slot);
  if (!isHash32(previous)) invalid("previousBlockhash", slot);
  if (slot === 0n ? parent !== 0n : parent >= slot) invalid("parentSlot", slot);
  const previousBlockhash = slot === 0n || previous === "1".repeat(32) ? null : previous;
  if (previousBlockhash === blockHash) invalid("previousBlockhash", slot);
  const rows = field(input, "transactions", slot);
  if (!Array.isArray(rows)) invalid("transactions", slot);
  assertWithinLimit("maxIntervals", rows.length, limits);
  const transactions: HistoricalBlockTransaction[] = [];
  let used = 0;
  for (let transactionIndex = 0; transactionIndex < rows.length; transactionIndex++) {
    const row = field(rows, transactionIndex, slot);
    const transactionBytes = decode(field(row, "transaction", slot), slot, used, limits);
    used += transactionBytes.length;
    const transactionId = identifier(transactionBytes, field(row, "version", slot), slot, maxVersion, limits);
    const meta = field(row, "meta", slot);
    if (meta !== null && (!meta || typeof meta !== "object" || Array.isArray(meta) || field(meta, "err", slot) === undefined)) invalid("meta", slot);
    const transaction = Object.freeze({
      transactionIndex,
      transactionId,
      meta: meta as HistoricalBlockTransaction["meta"],
      get transactionBytes() {
        return transactionBytes.slice();
      },
    });
    executions.set(transaction, outcome(transaction));
    transactions.push(transaction);
  }
  const block = Object.freeze({ slot, blockHash, parentSlot: slot === 0n ? null : parent, previousBlockhash, transactions: Object.freeze(transactions) });
  wireSizes.set(block, used);
  return block;
}
