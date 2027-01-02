import { keccak_256 } from "@noble/hashes/sha3.js";
import { getAddressEncoder, isAddress, type Address, type ReadonlyUint8Array } from "@solana/kit";
import { encodeCompactHeader, isHash } from "./encoding.js";
import { ProofError, ProofFormatError } from "./errors.js";
import { F1_LIMITS } from "./limits.js";
import { checkMetadata } from "./metadata.js";
import type { BinaryLeafScope, CompleteProof } from "./types.js";

type LeafFields = Omit<CompleteProof, "siblings">;
const text = new TextEncoder();
const legacyDomain = text.encode("F1-test");
const metadataDomain = text.encode("TypeHelm-test:metadata:v1");
const leafDomain = text.encode("TypeHelm-test:market-evidence:v1");
const addressEncoder = getAddressEncoder();

function digest(...parts: ReadonlyUint8Array[]): Uint8Array {
  const hash = keccak_256.create();
  for (const part of parts) hash.update(part as Uint8Array);
  return hash.digest();
}

function addressBytes(value: Address) {
  if (typeof value !== "string" || !isAddress(value)) throw new ProofError("INVALID_PROOF_FORMAT", "Expected a Solana address");
  return addressEncoder.encode(value);
}

function tags(proof: LeafFields) {
  if (!isHash(proof?.network) || !isHash(proof.market) || !isHash(proof.checkpoint))
    throw new ProofError("INVALID_PROOF_FORMAT", "Expected three 32-byte context tags");
  return [proof.network, proof.market, proof.checkpoint];
}

/** Preserve the original UTF-8 fixture preimage, including a leading BOM if present. */
export function hashF1Leaf(authority: Address, proof: LeafFields): Uint8Array {
  const context = tags(proof);
  checkMetadata(proof.metadata, "utf8");
  return digest(digest(legacyDomain, Uint8Array.of(1), addressBytes(authority), ...context, proof.metadata));
}

export function hashBinaryMetadata(bytes: ReadonlyUint8Array): Uint8Array {
  checkMetadata(bytes, "binary-v1");
  return digest(metadataDomain, bytes);
}

/** Hash the full evidence, including the selectors from the trusted scope.
 * Reconstruct F2 before calling. No root, sibling, fee payer or transaction version enters the leaf. */
export function hashBinaryProofLeaf(authority: Address, proof: LeafFields, scope: BinaryLeafScope): Uint8Array {
  if (scope?.treeVersion !== 1 || !isHash(scope.treeId)) throw new ProofError("INVALID_PROOF_FORMAT", "Invalid evidence tree");
  const inner = digest(
    leafDomain,
    Uint8Array.of(scope.treeVersion),
    addressBytes(scope.programAddress),
    addressBytes(authority),
    ...tags(proof),
    scope.treeId,
    encodeCompactHeader(scope),
    hashBinaryMetadata(proof.metadata),
  );
  return digest(inner);
}

/** Compute the candidate root using the same unsigned byte ordering as merkleVerify. */
export function computeProofRoot(leaf: ReadonlyUint8Array, siblings: readonly ReadonlyUint8Array[]): Uint8Array {
  if (!isHash(leaf) || !Array.isArray(siblings)) throw new ProofError("INVALID_PROOF_FORMAT", "Expected leaf and sibling hashes");
  const { minDepth, maxDepth } = F1_LIMITS;
  if (siblings.length < minDepth || siblings.length > maxDepth) throw new ProofFormatError("INVALID_PROOF_DEPTH", siblings.length, minDepth, maxDepth);
  let node: Uint8Array = leaf;
  for (const sibling of siblings) {
    if (!isHash(sibling)) throw new ProofError("INVALID_PROOF_FORMAT", "Expected a 32-byte sibling");
    const index = node.findIndex((byte, i) => byte !== sibling[i]);
    node = index >= 0 && node[index] > sibling[index] ? digest(sibling, node) : digest(node, sibling);
  }
  return node;
}
