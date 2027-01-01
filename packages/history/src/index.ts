export type {
  SchemaVersion,
  HistoricalTransactionId,
  CanonicalRecordId,
  HistoricalScope,
  CoverageExpectation,
  HistoricalAvailability,
  RecordStatus,
  DependencyStatus,
  HistoricalRecord,
  VerificationEvidence,
  VerificationPolicy,
  VerificationResult,
  EvidenceConflict,
  ProviderFinding,
  SourceReport,
} from "./types.js";
export { createHistoricalProviderSet, type HistoricalProviderSet, type ProviderSetOptions } from "./providers.js";
export { HistoryError, type HistoryErrorCode, type HistoryErrorDetails } from "./errors.js";
export type { ArchiveCompression } from "./compression.js";
export { compressHistoricalArchive, type CompressedArchive, type CompressionSource } from "./recovery.js";
export { createSqliteCompressionStore, type CompressionPart, type CompressionStore } from "./compressionStore.js";
export {
  decodeHistoricalArchive,
  encodeHistoricalArchive,
  reconstructHistoricalArchive,
  verifyHistoricalArchive,
  type ArchiveOptions,
  type ArchiveSink,
  type ArchiveSource,
  type VerifiedArchive,
} from "./archive.js";
export { decodeVerificationCheckpoint, type VerificationCursor } from "./checkpoint.js";
export type { MerkleRoot, MerkleSnapshot } from "./frontier.js";
export {
  computeMerkleRoot,
  createMerkleAccumulator,
  createMerkleProof,
  verifyMerkleProof,
  type MerkleAccumulator,
  type MerkleOptions,
  type MerkleProof,
} from "./merkle.js";
export { createSqliteCheckpointStore, type CheckpointCommit, type CheckpointStore, type CheckpointDatabase } from "./store.js";
export { verifyCheckpointedStream, type VerificationSource, type CheckpointOptions, type CommittedVerificationBatch } from "./resume.js";
export type { HistoricalStreamSource } from "./stream.js";
export { createVerificationPolicy, validateVerificationPolicy, type VerificationRequirements } from "./policy.js";
export { verifyTransactionSignatures } from "./signatures.js";
export { verifyHistoricalRecord, type HistoricalVerificationOptions } from "./verify.js";
export { verifyHistoricalStream, type HistoricalStreamInput, type HistoricalStreamOptions, type StreamVerification, type VerificationBatch } from "./stream.js";
export type { HistoricalEvidence } from "./evidence.js";
export {
  createHistoricalRpcReader,
  type HistoricalRpc,
  type HistoricalRpcOptions,
  type HistoricalRpcReader,
  type HistoricalReadOptions,
  type HistoricalSlot,
} from "./rpc.js";
export type { FinalizedBlock, HistoricalBlockTransaction } from "./rpcBlock.js";
export { decodeHistoricalRecord, decodeRecordIdentity, encodeHistoricalRecord } from "./canonical.js";
export {
  validateManifest,
  compareManifests,
  resolveExpectedCoverage,
  deriveRecordPosition,
  validateRecordPosition,
  type CoverageManifest,
  type ManifestBlock,
  type ManifestRange,
  type ResolvedCoverage,
  type PositionRange,
  type RecordPosition,
} from "./manifest.js";
export {
  createTransactionId,
  validateTransactionId,
  compareTransactionId,
  equalTransactionId,
  createRecordIdentity,
  validateRecordIdentity,
  compareRecordIdentity,
  equalRecordIdentity,
  encodeRecordIdentity,
  type RecordIdentityInput,
} from "./identity.js";
export {
  defaultVerificationLimits,
  resolveVerificationLimits,
  assertWithinLimit,
  assertIdentifierBytes,
  type VerificationLimit,
  type VerificationLimits,
} from "./limits.js";
