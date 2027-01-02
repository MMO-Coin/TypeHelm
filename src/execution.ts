/** Opt-in v0/v1 execution SDK. Proof coordination requires the @noble/hashes peer. */
export type * from "./execution/types.js";
export { ExecutionError, type ExecutionErrorCode } from "./execution/errors.js";
export { deriveExecutionId, assertExecutionIdentity, executionMessageDigest } from "./execution/identity.js";
export { createExecutionMachine } from "./execution/state.js";
export {
  createExecutionJournal,
  type ExecutionJournal,
  type JournalEntry,
  type JournalFees,
  type JournalHandle,
  type JournalStorage,
  type JournalUpdate,
  type RestartAction,
} from "./execution/journal.js";
export { createMemoryJournal, createMemoryStorage } from "./execution/memory.js";
export { openIndexedDbJournal } from "./execution/indexeddb.js";
export { defaultRetention, type JournalRetention } from "./execution/retention.js";
export { reconcileExecution, type HistoryRpc, type ReconciliationOptions, type ReconciliationResult } from "./execution/reconciliation.js";
export { bindHistoryProvider } from "./execution/history-policy.js";
export { submitExecutionWithRetry, type ExecutionRetryOptions } from "./execution/retry.js";
export {
  createExecutionCoordinator,
  resumeProofExecution,
  type ApproveProofStep,
  type ProofCoordinatorOptions,
  type ProofExecutionStatus,
  type ProofReview,
} from "./execution/coordinator.js";
export type ExecutionCoordinator = Awaited<ReturnType<typeof import("./execution/coordinator.js").createExecutionCoordinator>>;
export type ExecutionBudget = ExecutionCoordinator["budget"];
export type { ProofOperation, ProofRpc } from "./proofs/execution.js";
export { sampleExecutionFee, type FeeRpc } from "./execution/fees.js";
export type { DynamicPriorityFeeOptions, PriorityFeeEstimate } from "./compute.js";
export { recoverProofSession } from "./execution/recovery.js";
export { compareCheckpointCosts, createCheckpointLifecycle, type CleanupApproval, type CleanupRpc, type RentRpc } from "./proofs/checkpoint-lifecycle.js";
export {
  reconstructProofSession,
  type SessionAnchor,
  type SessionHistoryOptions,
  type SessionHistoryRecord,
  type SessionHistoryResult,
  type SessionHistoryRpc,
  type SessionPosition,
} from "./proofs/session-history.js";
export { exportExecutionEvidence, importExecutionEvidence, type EvidenceFormat, type ExecutionHint } from "./execution/export.js";
export { deriveBusinessOperationId, type BusinessOperation, type BusinessOperationId } from "./execution/operation.js";
export { bindBusinessOperation, type BusinessOperationBinding } from "./execution/operation-binding.js";
export { assertSameOperation } from "./execution/operation-conflict.js";
// Review and receipt types are portable. The lease-backed coordinator stays in execution/node.
export type { BundleBudget, BundleReview, ApproveBundle, BundleStatus, BundleResult } from "./execution/bundle/types.js";
export { OperationError, type OperationErrorCode } from "./execution/operation-errors.js";
export { createMemoryOperationStore, openIndexedDbOperationStore, type OperationStore } from "./execution/operation-store.js";
export { createOperationJournal, type OperationJournal } from "./execution/deduplication.js";
export {
  createTransactionCoordinator,
  resumeTransactionExecution,
  type TransactionCoordinator,
  type TransactionCoordinatorOptions,
  type TransactionExecutionStatus,
} from "./execution/transaction-coordinator.js";
export type { ApproveTransaction, TransactionReview } from "./execution/transaction-review.js";
export type { VerifyTransactionEffects, EffectResult } from "./execution/transaction-recovery.js";
export {
  executeProtectedTransaction,
  authorizeProtectedTransaction,
  executeAuthorizedTransaction,
  reconcileProtectedTransaction,
} from "./execution/delivery/protected.js";
export type * from "./execution/delivery/types.js";
export { createExecutionEvidence, createEconomicEvidence } from "./execution/evidence/adapter.js";
export type * from "./execution/evidence/types.js";
export { inspectExecutionHealth, type ExecutionDiagnostics } from "./execution/diagnostics.js";
export { executionHealth } from "./execution/health.js";
export { executionMetrics, type ExecutionMetrics, type ExecutionObservations } from "./execution/metrics.js";
export { redactExecutionState } from "./execution/redaction.js";
export { bindLookupRoute, type LookupRouteRpc } from "./execution/lookup-binding.js";
export { reviewLookupRoute, type LookupRouteReview } from "./execution/route-review.js";
export { createLandingCoordinator, resumeLandingExecution } from "./execution/landing.js";
export type { LandingPolicy } from "./execution/rpc-policy.js";
export { createEconomicVerifier } from "./execution/effects/verification.js";
export type * from "./execution/effects/types.js";
