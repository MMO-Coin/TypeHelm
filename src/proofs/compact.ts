import { requireHeader, requireTag, resolveProofContext } from "./context.js";
import { copyPath } from "./encoding.js";
import type { CompactProof, CompleteProof, MetadataProfile, ProofContext } from "./types.js";

/** Drop the F1 tags only if the pinned record reproduces every byte. */
export function compactProof(proof: CompleteProof, context: ProofContext, profile: MetadataProfile = "utf8"): CompactProof {
  const path = copyPath(proof, profile);
  const record = resolveProofContext(context, path.siblings.length);
  requireTag("network", proof.network, record.network);
  requireTag("market", proof.market, record.market);
  requireTag("checkpoint", proof.checkpoint, record.checkpoint);
  const { marketId, checkpointSequence, policyVersion } = record;
  return { marketId, checkpointSequence, policyVersion, ...path };
}

/** Restore the canonical header from the trusted record. Membership still needs verification. */
export function reconstructCompleteProof(proof: CompactProof, context: ProofContext, profile: MetadataProfile = "utf8"): CompleteProof {
  const path = copyPath(proof, profile);
  const record = resolveProofContext(context, path.siblings.length);
  requireHeader(proof, record);
  return {
    network: Uint8Array.from(record.network),
    market: Uint8Array.from(record.market),
    checkpoint: Uint8Array.from(record.checkpoint),
    ...path,
  };
}
