import type { LegacyStatus, MigrationDecision } from "./types.js";

const actions: Record<LegacyStatus, MigrationDecision> = {
  created: "approve-again",
  prepared: "rebuild",
  signed: "approve-again",
  uncertain: "reconcile",
  expired: "reconcile",
  confirmed: "verify-effects",
  finalized: "verify-effects",
  failed: "verify-failure",
  disputed: "disputed",
  corrupt: "quarantined",
};
export function classify(status: LegacyStatus): MigrationDecision {
  return Object.hasOwn(actions, status) ? actions[status] : "quarantined";
}
