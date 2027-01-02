import { ProofError, ProofFormatError, type ProofLengthErrorCode } from "./errors.js";
import type { F1Layout, ProofFormat, ProofLayout } from "./types.js";

/** The synthetic F1 profile has independent payload and transport limits. */
export const F1_LIMITS = Object.freeze({
  hashBytes: 32,
  headerBytes: 96,
  lengthBytes: 4,
  discriminatorBytes: 8,
  minMetadataBytes: 32,
  maxMetadataBytes: 4096,
  minDepth: 1,
  maxDepth: 64,
});

export function headerBytes(format: ProofFormat): number {
  if (format === "F1") return F1_LIMITS.headerBytes;
  if (format === "F2") return 20;
  throw new ProofError("INVALID_PROOF_FORMAT", "Expected F1 or F2");
}

function check(code: ProofLengthErrorCode, actual: number, min: number, max: number) {
  if (!Number.isSafeInteger(actual) || actual < min || actual > max) throw new ProofFormatError(code, actual, min, max);
}

export function checkMetadataLength(length: number) {
  check("INVALID_METADATA_LENGTH", length, F1_LIMITS.minMetadataBytes, F1_LIMITS.maxMetadataBytes);
}

/** Check declared lengths before any offset arithmetic. When provided, the
 * payload length must consume the whole proof, excluding the discriminator. */
export function getProofLayout(format: ProofFormat, metadataBytes: number, depth: number, payloadBytes?: number): ProofLayout {
  const limits = F1_LIMITS;
  const metadataOffset = headerBytes(format) + limits.lengthBytes;
  checkMetadataLength(metadataBytes);
  check("INVALID_PROOF_DEPTH", depth, limits.minDepth, limits.maxDepth);
  const depthOffset = metadataOffset + metadataBytes;
  const siblingsOffset = depthOffset + limits.lengthBytes;
  const proofBytes = siblingsOffset + depth * limits.hashBytes;
  if (payloadBytes !== undefined) check("INVALID_PROOF_LENGTH", payloadBytes, proofBytes, proofBytes);
  return { metadataOffset, depthOffset, siblingsOffset, proofBytes };
}

export function getF1Layout(metadataBytes: number, depth: number, payloadBytes?: number): F1Layout {
  const layout = getProofLayout("F1", metadataBytes, depth, payloadBytes);
  return { ...layout, instructionBytes: F1_LIMITS.discriminatorBytes + layout.proofBytes };
}

export function estimateProofSize(format: ProofFormat, metadataBytes: number, depth: number): number {
  return getProofLayout(format, metadataBytes, depth).proofBytes;
}
