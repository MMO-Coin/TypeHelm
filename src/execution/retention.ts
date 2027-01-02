import type { JournalEntry } from "./journal.js";
import { ExecutionError } from "./errors.js";

const day = 86400000;
export interface JournalRetention {
  readonly successMs: number;
  readonly failureMs: number;
  readonly maxSettled: number;
}
export const defaultRetention: JournalRetention = Object.freeze({ successMs: 30 * day, failureMs: 7 * day, maxSettled: 1000 });

/** Never evict pending, disputed or merely confirmed attempts under quota pressure. */
export function expiredEntries(entries: readonly JournalEntry[], now: number, policy: JournalRetention) {
  const { successMs, failureMs, maxSettled } = policy;
  if (![now, successMs, failureMs, maxSettled].every((n) => Number.isSafeInteger(n) && n >= 0))
    throw new ExecutionError("INVALID_EXECUTION_STATE", "Invalid journal retention");
  const settled = entries
    .filter(({ state, proof, sessionAddress }) => {
      if (proof && sessionAddress && !(state.status === "cancelled" && state.stepIndex === 0))
        return state.status === "finalized" && (state.step === "finish" || state.step === "cancel");
      return ["blocked", "expired", "cancelled", "failed", "finalized"].includes(state.status);
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.state.executionId.localeCompare(b.state.executionId));
  return settled.filter(({ updatedAt, state }, index) => index >= maxSettled || now - updatedAt >= (state.status === "finalized" ? successMs : failureMs));
}
