export type ExecutionErrorCode =
  | "INVALID_EXECUTION_INTENT"
  | "EXECUTION_ID_MISMATCH"
  | "INVALID_EXECUTION_STATE"
  | "EXECUTION_ATTEMPT_MISMATCH"
  | "INVALID_EXECUTION_RECEIPT"
  | "EXECUTION_ALREADY_ACTIVE"
  | "JOURNAL_UNAVAILABLE"
  | "JOURNAL_CORRUPTED"
  | "RECOVERY_REQUIRED";

export class ExecutionError extends Error {
  readonly name = "ExecutionError";
  constructor(
    readonly code: ExecutionErrorCode,
    message: string,
  ) {
    super(message);
  }
}
