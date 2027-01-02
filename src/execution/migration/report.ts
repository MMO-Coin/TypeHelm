import { digest, requirePlan } from "./inspect.js";
import type { ExecutionMigration, MigrationDecision } from "./types.js";

/** Safe for logs. Keep the private snapshot and original journal separately. */
export function migrationReport(plan: ExecutionMigration) {
  requirePlan(plan);
  const counts: Partial<Record<MigrationDecision, number>> = {};
  let unmapped = 0;
  for (const entry of plan.entries) {
    counts[entry.decision] = (counts[entry.decision] ?? 0) + 1;
    if (!entry.operationId) unmapped++;
  }
  return Object.freeze({ digest: digest(JSON.stringify(plan)), total: plan.entries.length, unmapped, counts: Object.freeze(counts) });
}
