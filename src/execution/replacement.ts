import { ExecutionError } from "./errors.js";
import type { JournalHandle } from "./journal.js";
import type { JournalFees } from "./journal.js";
import { TransactionCompatibilityError } from "../transactions/errors.js";

/** Never replace a possibly delivered packet, including after timeout or expiry. */
export function requireUnsent(handle: JournalHandle) {
  const { state } = handle.entry;
  if (state.step !== "direct" || state.stepIndex !== 0 || !["created", "planned", "prepared", "awaiting-signatures", "signed"].includes(state.status))
    throw new ExecutionError("RECOVERY_REQUIRED", "Reconcile the original signature before any replacement");
  return state.attempt + 1;
}
export function checkReplacementFees(prior: JournalFees | undefined, next: JournalFees) {
  if (
    prior &&
    (next.priorityLamports > prior.priorityLamports ||
      next.baseLamports + next.priorityLamports > prior.baseLamports + prior.priorityLamports ||
      next.tipLamports > prior.tipLamports ||
      next.rentLamports > prior.rentLamports)
  )
    throw new TransactionCompatibilityError("FEE_CAP_EXCEEDED", "A refreshed review cannot increase the prior fee quote");
}
