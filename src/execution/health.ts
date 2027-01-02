import type { ExecutionMetrics } from "./metrics.js";

/** Advisory only. No health result permits submission or proves settlement. */
export function executionHealth(metrics: ExecutionMetrics) {
  if (metrics.disputed || metrics.historyDisputed || metrics.rpcDisagreements) return "disputed";
  if (
    metrics.unknown ||
    metrics.unresolvedEvidence ||
    metrics.historyUnknown ||
    metrics.historyIncomplete ||
    metrics.workerContention ||
    metrics.expired ||
    metrics.outstandingRentLamports === null
  )
    return "attention";
  return metrics.pending ? "pending" : "clear";
}
