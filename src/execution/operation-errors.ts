export type OperationErrorCode = "INVALID_OPERATION" | "OPERATION_MISMATCH" | "OPERATION_ALREADY_BOUND" | "OPERATION_RECONCILIATION_REQUIRED";

export class OperationError extends Error {
  readonly name = "OperationError";
  constructor(
    readonly code: OperationErrorCode,
    message: string,
  ) {
    super(message);
  }
}
