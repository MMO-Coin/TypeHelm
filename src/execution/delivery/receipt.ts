import { ExecutionError } from "../errors.js";
import { isU64 } from "../../proofs/metadata.js";
import type { BundleQuery, BundleReceipt, RelayQuery, RelayReceipt } from "./types.js";

export function serviceId(value: string) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value))
    throw new ExecutionError("INVALID_EXECUTION_INTENT", "Expected a credential-free relay name");
  return value;
}

export function validateReceipt(query: RelayQuery, response: RelayReceipt): RelayReceipt {
  const { receiptId, status, channel, signature, operationId, executionId } = response ?? {};
  if (
    channel !== query.channel ||
    signature !== query.signature ||
    operationId !== query.operationId ||
    executionId !== query.executionId ||
    typeof receiptId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(receiptId) ||
    (status !== "accepted" && status !== "pending" && status !== "rejected")
  )
    throw new ExecutionError("INVALID_EXECUTION_RECEIPT", "Unrelated protected delivery receipt");
  return Object.freeze({ ...query, receiptId, status });
}

export function validateBundleReceipt(query: BundleQuery, reply: BundleReceipt): BundleReceipt {
  const { channel, bundleId, operationId, signatures, receiptId, status, slot } = reply ?? {};
  if (
    channel !== query.channel ||
    bundleId !== query.bundleId ||
    operationId !== query.operationId ||
    !Array.isArray(signatures) ||
    signatures.length !== query.signatures.length ||
    !query.signatures.every((s, i) => s === signatures[i]) ||
    typeof receiptId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(receiptId) ||
    (status === "landed" ? !isU64(slot) : slot !== undefined || !["accepted", "pending", "rejected", "duplicate"].includes(status))
  )
    throw new ExecutionError("INVALID_EXECUTION_RECEIPT", "Conflicting bundle receipt");
  return Object.freeze(status === "landed" ? { ...query, receiptId, status, slot } : { ...query, receiptId, status });
}
