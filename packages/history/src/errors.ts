export type HistoryErrorCode =
  | "INVALID_RECORD"
  | "INVALID_ARCHIVE"
  | "ARCHIVE_INTEGRITY_MISMATCH"
  | "INVALID_IDENTITY"
  | "UNSUPPORTED_SCHEMA"
  | "UNSUPPORTED_TRANSACTION_VERSION"
  | "NETWORK_MISMATCH"
  | "INVALID_SIGNATURE"
  | "MISSING_EVIDENCE"
  | "PROVIDER_UNAVAILABLE"
  | "CONFLICTING_EVIDENCE"
  | "INVALID_LIMIT"
  | "LIMIT_EXCEEDED"
  | "INVALID_MANIFEST"
  | "INVALID_RECONSTRUCTION"
  | "INVALID_POLICY"
  | "STALE_CHECKPOINT"
  | "INVALID_CHECKPOINT_STORE"
  | "ABORTED";

export interface HistoryErrorDetails {
  readonly field?: string;
  readonly actual?: number | bigint;
  readonly allowed?: number;
  readonly availableBytes?: bigint;
  readonly version?: number;
  readonly slot?: bigint;
}

export class HistoryError extends Error {
  readonly name = "HistoryError";
  readonly details: HistoryErrorDetails;

  constructor(
    readonly code: HistoryErrorCode,
    message: string,
    details: HistoryErrorDetails = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.details = Object.freeze({ ...details });
  }
}
