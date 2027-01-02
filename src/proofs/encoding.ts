import type { ReadonlyUint8Array } from "@solana/kit";
import { ProofError, ProofFormatError } from "./errors.js";
import { checkMetadataLength, estimateProofSize, F1_LIMITS, getProofLayout, headerBytes } from "./limits.js";
import { checkMetadata, isU64 } from "./metadata.js";
import type { CompactHeader, CompactProof, CompleteProof, MetadataProfile, ProofFormat, ProofPath } from "./types.js";

export { isU64 } from "./metadata.js";

const { hashBytes, lengthBytes, maxMetadataBytes, maxDepth } = F1_LIMITS;

function invalid(field: string): never {
  throw new ProofError("INVALID_PROOF_FORMAT", "Invalid proof field " + field);
}

export function isHash(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.length === hashBytes;
}

export function validHeader(header: CompactHeader): boolean {
  return (
    isU64(header?.marketId) &&
    isU64(header.checkpointSequence) &&
    Number.isInteger(header.policyVersion) &&
    header.policyVersion >= 0 &&
    header.policyVersion <= 0xffffffff
  );
}

function validatePath(format: ProofFormat, path: ProofPath, profile: MetadataProfile) {
  if (!(path?.metadata instanceof Uint8Array) || !Array.isArray(path.siblings)) invalid("path");
  const layout = getProofLayout(format, path.metadata.length, path.siblings.length);
  checkMetadata(path.metadata, profile);
  for (const sibling of path.siblings) if (!isHash(sibling)) invalid("sibling");
  return layout;
}

export function copyPath(path: ProofPath, profile: MetadataProfile = "utf8"): ProofPath {
  validatePath("F1", path, profile);
  return { metadata: Uint8Array.from(path.metadata), siblings: path.siblings.map((hash) => Uint8Array.from(hash)) };
}

function encodePath(format: ProofFormat, proof: ProofPath, profile: MetadataProfile) {
  const layout = validatePath(format, proof, profile);
  const bytes = new Uint8Array(layout.proofBytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(headerBytes(format), proof.metadata.length, true);
  bytes.set(proof.metadata, layout.metadataOffset);
  view.setUint32(layout.depthOffset, proof.siblings.length, true);
  proof.siblings.forEach((sibling, i) => bytes.set(sibling, layout.siblingsOffset + i * hashBytes));
  return bytes;
}

export function encodeCompleteProof(proof: CompleteProof, profile: MetadataProfile = "utf8"): Uint8Array {
  if (!isHash(proof?.network) || !isHash(proof.market) || !isHash(proof.checkpoint)) invalid("context tags");
  const bytes = encodePath("F1", proof, profile);
  bytes.set(proof.network, 0);
  bytes.set(proof.market, hashBytes);
  bytes.set(proof.checkpoint, 2 * hashBytes);
  return bytes;
}

export function encodeCompactHeader(proof: CompactHeader): Uint8Array {
  if (!validHeader(proof)) invalid("compact header");
  const bytes = new Uint8Array(headerBytes("F2"));
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, proof.marketId, true);
  view.setBigUint64(8, proof.checkpointSequence, true);
  view.setUint32(16, proof.policyVersion, true);
  return bytes;
}

/** Serialize selectors only. Use compactProof to check the full context before dropping F1 tags. */
export function encodeCompactProof(proof: CompactProof, profile: MetadataProfile = "utf8"): Uint8Array {
  const header = encodeCompactHeader(proof);
  const bytes = encodePath("F2", proof, profile);
  bytes.set(header);
  return bytes;
}

/** The instruction selects the format. Never guess from a length or retry a failed parse as another format. */
export function decodeProof(format: "F1", input: ReadonlyUint8Array, profile?: MetadataProfile): CompleteProof;
export function decodeProof(format: "F2", input: ReadonlyUint8Array, profile?: MetadataProfile): CompactProof;
export function decodeProof(format: ProofFormat, input: ReadonlyUint8Array, profile?: MetadataProfile): CompleteProof | CompactProof;
export function decodeProof(format: ProofFormat, input: ReadonlyUint8Array, profile: MetadataProfile = "utf8"): CompleteProof | CompactProof {
  const header = headerBytes(format);
  if (!(input instanceof Uint8Array)) invalid("payload");
  const max = estimateProofSize(format, maxMetadataBytes, maxDepth);
  const prefix = header + lengthBytes;
  if (input.length < prefix || input.length > max) throw new ProofFormatError("INVALID_PROOF_LENGTH", input.length, prefix, max);
  // Bound the copy first. Buffer.slice would alias the caller's storage.
  const bytes = Uint8Array.from(input);
  const view = new DataView(bytes.buffer);
  const length = view.getUint32(header, true);
  checkMetadataLength(length);
  const depthOffset = prefix + length;
  if (depthOffset + lengthBytes > bytes.length) throw new ProofFormatError("INVALID_PROOF_LENGTH", bytes.length, depthOffset + lengthBytes, max);
  const depth = view.getUint32(depthOffset, true);
  const layout = getProofLayout(format, length, depth, bytes.length);
  const metadata = bytes.subarray(layout.metadataOffset, layout.depthOffset);
  checkMetadata(metadata, profile);
  const siblings = Array.from({ length: depth }, (_, i) => {
    const start = layout.siblingsOffset + i * hashBytes;
    return bytes.subarray(start, start + hashBytes);
  });
  if (format === "F1")
    return {
      network: bytes.subarray(0, hashBytes),
      market: bytes.subarray(hashBytes, 2 * hashBytes),
      checkpoint: bytes.subarray(2 * hashBytes, header),
      metadata,
      siblings,
    };
  return {
    marketId: view.getBigUint64(0, true),
    checkpointSequence: view.getBigUint64(8, true),
    policyVersion: view.getUint32(16, true),
    metadata,
    siblings,
  };
}

export function decodeCompleteProof(input: ReadonlyUint8Array, profile: MetadataProfile = "utf8"): CompleteProof {
  return decodeProof("F1", input, profile);
}

export function decodeCompactProof(input: ReadonlyUint8Array, profile: MetadataProfile = "utf8"): CompactProof {
  return decodeProof("F2", input, profile);
}
