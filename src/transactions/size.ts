import {
  blockhash,
  compileTransaction,
  getCompiledTransactionMessageDecoder,
  getShortU16Encoder,
  getTransactionSize,
  type BlockhashLifetimeConstraint,
} from "@solana/kit";
import { getTransactionLimits } from "./limits.js";
import { assembleTransactionMessage, type BuiltTransactionMessage, type TransactionMessageRequest } from "./message.js";
import type { TransactionSizeReport } from "./types.js";

export interface ExactTransactionSize extends TransactionSizeReport {
  /** Serialized message alone, excluding signature slots and any signature count prefix. */
  readonly messageBytes: number;
  readonly staticAccountCount: number;
  readonly lookupAccountCount: number;
  /** Only the selected wire ceiling is tested. This is not a capability or execution check. */
  readonly fits: boolean;
}

// The lifetime occupies 32 bytes in both formats. This value never leaves the estimator.
const offlineLifetime = { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n };
const shortU16 = getShortU16Encoder();

/** Size an unsigned request without signing or RPC. Negative remainingBytes reports
 * the exact overrun. The public builder still rejects oversized messages. */
export function estimateTransactionSize(request: TransactionMessageRequest, lifetime?: BlockhashLifetimeConstraint): ExactTransactionSize;
/** Measure an existing message. Supply the policy ceiling again if it is below the format limit. */
export function estimateTransactionSize(message: BuiltTransactionMessage, maxWireBytes?: number): ExactTransactionSize;
export function estimateTransactionSize(
  input: TransactionMessageRequest | BuiltTransactionMessage,
  option?: BlockhashLifetimeConstraint | number,
): ExactTransactionSize {
  if ("lifetimeConstraint" in input) {
    const limits = getTransactionLimits(input.version, typeof option === "number" ? option : undefined);
    return measure(input, limits.maxWireBytes);
  }
  const limits = getTransactionLimits(input.version, input.maxWireBytes);
  // The payer's address is sufficient. Kit would otherwise freeze the caller's signer.
  const feePayer = typeof input.feePayer === "string" ? input.feePayer : input.feePayer.address;
  const lifetime = typeof option === "object" ? option : offlineLifetime;
  // Both instruction formats can represent a u16 payload length even if it exceeds the packet limit.
  const message = assembleTransactionMessage({ ...input, feePayer }, lifetime, limits, 0xffff);
  return measure(message, limits.maxWireBytes);
}

function measure(message: BuiltTransactionMessage, maxWireBytes: number): ExactTransactionSize {
  // Use the actual Kit envelope and compiled account order, including privilege promotion and ALTs.
  const tx = compileTransaction(message);
  const wireBytes = getTransactionSize(tx);
  const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const signatureCount = compiled.header.numSignerAccounts;
  const signatureBytes = signatureCount * 64;
  const staticAccountCount = compiled.staticAccounts.length;
  const staticAddressBytes = staticAccountCount * 32;
  const instructionCount = message.instructions.length;
  let lookupAccountCount = 0;
  let lookupBytes = 0;
  let instructionBytes = 0;
  let configBytes = 0;
  // Version, three header bytes, blockhash and all top-level vector counts.
  let envelopeBytes = 1 + 3 + 32;
  if (compiled.version === 0) {
    const tables = compiled.addressTableLookups ?? [];
    for (const count of [signatureCount, staticAccountCount, instructionCount, tables.length]) envelopeBytes += shortU16.getSizeFromValue(count);
    for (const table of tables) {
      lookupBytes += 32;
      for (const indices of [table.writableIndexes, table.readonlyIndexes]) {
        lookupAccountCount += indices.length;
        lookupBytes += shortU16.getSizeFromValue(indices.length) + indices.length;
      }
    }
    // v0 compute budget instructions are ordinary instructions on the wire.
    for (const ix of compiled.instructions) {
      const accounts = ix.accountIndices?.length ?? 0;
      const data = ix.data?.byteLength ?? 0;
      instructionBytes += 1 + shortU16.getSizeFromValue(accounts) + accounts + shortU16.getSizeFromValue(data) + data;
    }
  } else if (compiled.version === 1) {
    envelopeBytes += 2; // u8 instruction and static account counts, no signature vector prefix
    configBytes = 4; // config mask
    for (const entry of compiled.configValues) configBytes += entry.kind === "u64" ? 8 : 4;
    for (const header of compiled.instructionHeaders) instructionBytes += 4 + header.numInstructionAccounts + header.numInstructionDataBytes;
  }
  if (compiled.version !== message.version || envelopeBytes + signatureBytes + staticAddressBytes + lookupBytes + instructionBytes + configBytes !== wireBytes)
    throw new Error("Transaction size breakdown disagrees with the Kit wire codec");
  return Object.freeze({
    version: compiled.version,
    wireBytes,
    messageBytes: tx.messageBytes.byteLength,
    maxWireBytes,
    remainingBytes: maxWireBytes - wireBytes,
    fits: wireBytes <= maxWireBytes,
    signatureCount,
    accountCount: staticAccountCount + lookupAccountCount,
    staticAccountCount,
    lookupAccountCount,
    instructionCount,
    signatureBytes,
    staticAddressBytes,
    lookupBytes,
    instructionBytes,
    configBytes,
    envelopeBytes,
  });
}
