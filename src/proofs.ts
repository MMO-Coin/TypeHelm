/** Opt-in proof SDK for the TypeHelm evidence verifier ABI. Requires @noble/hashes. */
export type * from "./proofs/types.js";
export { ProofError, ProofFormatError, type ProofErrorCode, type ProofLengthErrorCode } from "./proofs/errors.js";
export { F1_LIMITS, getProofLayout, getF1Layout, estimateProofSize } from "./proofs/limits.js";
export { encodeCompleteProof, encodeCompactProof, decodeProof, decodeCompleteProof, decodeCompactProof } from "./proofs/encoding.js";
export { encodeBinaryMetadata, decodeBinaryMetadata } from "./proofs/metadata.js";
export { hashF1Leaf, hashBinaryMetadata, hashBinaryProofLeaf, computeProofRoot } from "./proofs/hashing.js";
export { resolveProofContext } from "./proofs/context.js";
export { compactProof, reconstructCompleteProof } from "./proofs/compact.js";
export { proofAccounts, proofInstructions, type ProofClaim } from "./proofs/claims.js";
export {
  planProofExecution,
  planHybridProofExecution,
  planIncrementalProofExecution,
  planCheckpointClaim,
  planCheckpointPublication,
  type ProofExecutionRequest,
  type ProofExecutionPlan,
  type ProofExecutionWithFallback,
  type ProofCandidate,
  type ProofSelection,
  type HybridProofOptions,
  type HybridProofPlan,
  type HybridSelection,
  type HybridCandidate,
  type HybridRejection,
  type IncrementalExecutionPlan,
  type CheckpointExecutionPlan,
} from "./proofs/planner.js";
export {
  PROOF_BUFFER_SPACE,
  nextProofUploadStep,
  cancelProofInstruction,
  type TemporaryProofOptions,
  type TemporaryStep,
  type ProofWrite,
  type ProofSessionPlan,
  type TemporaryProofPlan,
  type TemporaryFailure,
} from "./proofs/temporary.js";
export {
  verificationSpace,
  nextVerificationStep,
  cancelVerificationInstruction,
  type IncrementalProofOptions,
  type VerificationStep,
  type IncrementalProofPlan,
} from "./proofs/incremental.js";
export {
  CHECKPOINT_SPACE,
  OBSERVATION_DEPTH,
  MARKET_DEPTH,
  getCheckpointAddress,
  closeCheckpointInstruction,
  type CheckpointAccount,
  type CheckpointPublication,
} from "./proofs/checkpoint.js";
export { planSponsoredProofExecution, type ProofSponsorship, type SponsoredProofState } from "./proofs/sponsorship.js";
export { readProofTransaction, type ProofArchive, type ProofHistoryOptions, type HistoricalProofClaim } from "./proofs/history.js";
