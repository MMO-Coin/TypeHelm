import type { KeeperOutcome, KeeperRecord, KeeperUpdate } from "./types.js";

export interface RetryLimits {
  initialBackoffMs: number;
  maxBackoffMs: number;
  maxFailures: number;
}

export function nextKeeperState(record: KeeperRecord, outcome: KeeperOutcome, now: number, limits: RetryLimits): KeeperUpdate | null {
  if (outcome === "completed" || outcome === "cancelled" || outcome === "expired" || outcome === "failed") return null;
  const failures = outcome === "ready" ? 0 : outcome === "retry" || outcome === "pending" ? Math.min(record.failures + 1, limits.maxFailures) : record.failures;
  // Missing receipts remain observable at the capped interval. New work with
  // repeated errors needs explicit intervention after the failure limit.
  const phase =
    outcome === "paused" || (outcome === "retry" && failures >= limits.maxFailures)
      ? "paused"
      : outcome === "pending" || outcome === "interrupted"
        ? "pending"
        : "queued";
  const delay = outcome === "ready" || outcome === "interrupted" ? 0 : Math.min(limits.maxBackoffMs, limits.initialBackoffMs * 2 ** Math.max(0, failures - 1));
  const due = now + delay;
  return { phase, since: due, due, failures };
}
