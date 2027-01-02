import { bytesEqual, isAddress, type ReadonlyUint8Array } from "@solana/kit";
import { isHash, validHeader } from "./encoding.js";
import { isU64 } from "./metadata.js";
import { ProofError } from "./errors.js";
import type { CompactHeader, ProofContext, ProofContextRecord } from "./types.js";
import { F1_LIMITS } from "./limits.js";

function mismatch(field: string): never {
  throw new ProofError("CONTEXT_MISMATCH", "Proof context mismatch for " + field);
}

export function requireTag(field: string, actual: ReadonlyUint8Array, expected: ReadonlyUint8Array) {
  if (!isHash(expected) || !isHash(actual) || !bytesEqual(actual, expected)) mismatch(field);
}

export function requireHeader(actual: CompactHeader, expected: CompactHeader) {
  if (!validHeader(actual) || !validHeader(expected)) mismatch("selectors");
  if (actual.marketId !== expected.marketId) mismatch("marketId");
  if (actual.checkpointSequence !== expected.checkpointSequence) mismatch("checkpointSequence");
  if (actual.policyVersion !== expected.policyVersion) mismatch("policyVersion");
}

/** Check one scoped lookup against independent expectations. The caller authenticates
 * the snapshot. These checks do not verify a Merkle path or grant a claim. */
export function resolveProofContext(context: ProofContext, depth: number): ProofContextRecord {
  if (!context?.expected || !Array.isArray(context.records) || context.records.length === 0)
    throw new ProofError("CONTEXT_UNAVAILABLE", "Missing authenticated market evidence");
  const { expected, records, slot } = context;
  if (records.length !== 1) mismatch("ambiguous mapping");
  const record: ProofContextRecord = records[0];
  if (!record || record.domain !== "market-evidence") mismatch("domain");
  if (typeof expected.programAddress !== "string" || !isAddress(expected.programAddress) || record.owner !== expected.programAddress) mismatch("owner");
  if (typeof expected.recordAddress !== "string" || !isAddress(expected.recordAddress) || record.address !== expected.recordAddress) mismatch("address");
  requireHeader(record, expected);
  requireTag("network", record.network, expected.network);
  requireTag("treeId", record.treeId, expected.treeId);
  requireTag("root", record.root, expected.root);
  if (!isHash(record.market) || !isHash(record.checkpoint)) mismatch("context tags");
  if (record.treeVersion !== 1 || record.depth !== depth || !Number.isInteger(depth) || depth < F1_LIMITS.minDepth || depth > F1_LIMITS.maxDepth)
    mismatch("tree version or depth");
  if (record.status !== "finalized") mismatch("finality");
  if (!isU64(slot) || !isU64(record.validFromSlot) || !isU64(record.validUntilSlot) || slot < record.validFromSlot || slot >= record.validUntilSlot)
    mismatch("validity window");
  return record;
}
