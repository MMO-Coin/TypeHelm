import type { ExecutionStatus } from "./types.js";

const statuses = {
  created: true,
  planned: true,
  prepared: true,
  "awaiting-signatures": true,
  signed: true,
  submitting: true,
  submitted: true,
  confirmed: true,
  finalized: true,
  blocked: true,
  unknown: true,
  expired: true,
  reconciling: true,
  failed: true,
  cancelled: true,
  disputed: true,
} satisfies Record<ExecutionStatus, true>;

/** Project only known primitive values. Never serialize an error, receipt or RPC object. */
export function redactExecutionState(input: unknown) {
  try {
    if (!input || typeof input !== "object") return null;
    const { version, status, attempt } = input as { version: unknown; status: ExecutionStatus; attempt: number };
    if ((version !== 0 && version !== 1) || typeof status !== "string" || !Object.hasOwn(statuses, status) || !Number.isSafeInteger(attempt) || attempt < 0)
      return null;
    return Object.freeze({ version, status, attempt });
  } catch {
    return null;
  }
}
