import type { EvidenceReport } from "./evidence/types.js";
import type { JournalFees, JournalEntry } from "./journal.js";
import { redactExecutionState } from "./redaction.js";

export interface ExecutionObservations {
  /** Supply each verified charge or refund once. Prepared fee estimates are excluded. */
  readonly settled?: readonly JournalFees[];
  readonly evidence?: readonly Pick<EvidenceReport, "status" | "coverage">[];
  /** Events since the start of the application's observation window. */
  readonly events?: readonly ("retry" | "contention" | "rpc-disagreement")[];
}

export function executionMetrics(entries: readonly JournalEntry[], observations: ExecutionObservations = {}) {
  let pending = 0,
    unknown = 0,
    disputed = 0,
    expired = 0,
    retries = 0,
    workerContention = 0,
    rpcDisagreements = 0;
  let unresolvedEvidence = 0,
    historyComplete = 0,
    historyIncomplete = 0,
    historyDisputed = 0,
    historyUnknown = 0;
  let settledSamples = 0;
  let fees = 0n,
    rent = 0n,
    refunds = 0n;
  for (const entry of entries) {
    const state = redactExecutionState(entry.state);
    if (!state) throw new TypeError("Invalid execution observation");
    const { status } = state;
    if (!["finalized", "failed", "blocked", "expired", "cancelled"].includes(status)) pending++;
    if (status === "unknown") unknown++;
    if (status === "disputed") disputed++;
    if (status === "expired") expired++;
  }
  for (const event of observations.events ?? []) {
    switch (event) {
      case "retry":
        retries++;
        break;
      case "contention":
        workerContention++;
        break;
      case "rpc-disagreement":
        rpcDisagreements++;
        break;
      default:
        throw new TypeError("Invalid execution event");
    }
  }
  for (const { status, coverage } of observations.evidence ?? []) {
    if (status === "unresolved") unresolvedEvidence++;
    else if (status !== "verified" && status !== "failed" && status !== "disputed") throw new TypeError("Invalid evidence status");
    if (status === "disputed" || coverage === "disputed") historyDisputed++;
    else if (coverage === "complete") historyComplete++;
    else if (coverage === "incomplete") historyIncomplete++;
    else historyUnknown++;
  }
  for (const { baseLamports, priorityLamports, tipLamports, rentLamports, refundLamports } of observations.settled ?? []) {
    if (![baseLamports, priorityLamports, tipLamports, rentLamports, refundLamports].every((n) => typeof n === "bigint" && n >= 0n && n < 1n << 64n))
      throw new TypeError("Invalid settlement");
    settledSamples++;
    fees += baseLamports + priorityLamports + tipLamports;
    rent += rentLamports;
    refunds += refundLamports;
  }
  return Object.freeze({
    pending,
    unknown,
    disputed,
    expired,
    retries,
    workerContention,
    rpcDisagreements,
    unresolvedEvidence,
    historyComplete,
    historyIncomplete,
    historyDisputed,
    historyUnknown,
    settledSamples,
    feeLamports: String(fees),
    rentLamports: String(rent),
    refundLamports: String(refunds),
    outstandingRentLamports: refunds > rent ? null : String(rent - refunds),
  });
}
export type ExecutionMetrics = ReturnType<typeof executionMetrics>;
