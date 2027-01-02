export type TransactionErrorCode =
  | "UNSUPPORTED_TRANSACTION_VERSION"
  | "INVALID_TRANSACTION_LIMIT"
  | "TRANSACTION_TOO_LARGE"
  | "ACCOUNT_LIMIT_EXCEEDED"
  | "SIGNATURE_LIMIT_EXCEEDED"
  | "INSTRUCTION_LIMIT_EXCEEDED"
  | "CLUSTER_MISMATCH"
  | "CLUSTER_VERSION_UNSUPPORTED"
  | "WALLET_VERSION_UNSUPPORTED"
  | "RPC_VERSION_UNSUPPORTED"
  | "INVALID_TRANSACTION_WIRE"
  | "INVALID_TRANSACTION_RESPONSE"
  | "INVALID_RESOURCE_CONFIG"
  | "SIMULATION_FAILED"
  | "INVALID_SIMULATION_RESULT"
  | "FEE_UNAVAILABLE"
  | "INVALID_FEE_QUOTE"
  | "INVALID_LOOKUP_TABLE"
  | "INVALID_TRANSACTION_LIFETIME"
  | "MISSING_REQUIRED_SIGNER"
  | "UNEXPECTED_SIGNER"
  | "INVALID_SIGNATURE"
  | "MESSAGE_CHANGED"
  | "FEE_CAP_EXCEEDED"
  | "BLOCKHASH_EXPIRED"
  | "ALREADY_SUBMITTED"
  | "SUBMISSION_REJECTED"
  | "TRANSACTION_FAILED"
  | "CONFIRMATION_UNKNOWN";

export interface TransactionErrorDetails {
  readonly version?: number;
  readonly field?: string;
  readonly actual?: number | bigint | string;
  readonly allowed?: number | bigint | string;
  readonly walletIndex?: number;
  readonly signature?: string;
  readonly slot?: bigint;
}

export class TransactionCompatibilityError extends Error {
  readonly name = "TransactionCompatibilityError";
  readonly details: TransactionErrorDetails;

  constructor(
    readonly code: TransactionErrorCode,
    message: string,
    details: TransactionErrorDetails = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.details = Object.freeze({ ...details });
  }
}
