import { TransactionCompatibilityError, type TransactionErrorCode } from "./errors.js";
import type { TransactionLimits, TransactionUsage, TransactionVersion } from "./types.js";

// Conservative limits shared by the deployed formats and Kit 8.5. Larger bank limits
// require independent codec and transport qualification before raising these caps.
const shared = {
  maxAccounts: 64,
  maxSignatures: 12,
  maxInstructions: 64,
  maxAccountsPerInstruction: 255,
  maxComputeUnits: 1_400_000,
  maxLoadedAccountsDataBytes: 64 * 1024 * 1024,
  defaultHeapBytes: 32 * 1024,
  maxHeapBytes: 256 * 1024,
};
const limits: Record<TransactionVersion, TransactionLimits> = {
  0: Object.freeze({ ...shared, version: 0, maxWireBytes: 1232, addressLookupTables: true }),
  1: Object.freeze({ ...shared, version: 1, maxWireBytes: 4096, addressLookupTables: false }),
};

/** Caller policy may only reduce the format's wire ceiling. */
export function getTransactionLimits(version: TransactionVersion = 0, maxWireBytes?: number): TransactionLimits {
  if (version !== 0 && version !== 1)
    throw new TransactionCompatibilityError("UNSUPPORTED_TRANSACTION_VERSION", "Expected transaction version 0 or 1", { version });
  const base = limits[version];
  if (maxWireBytes === undefined) return base;
  if (!Number.isSafeInteger(maxWireBytes) || maxWireBytes < 1 || maxWireBytes > base.maxWireBytes)
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIMIT", "Invalid maxWireBytes for v" + version, {
      version,
      field: "maxWireBytes",
      actual: maxWireBytes,
      allowed: base.maxWireBytes,
    });
  return Object.freeze({ ...base, maxWireBytes });
}

// The builder checks counts before invoking codecs with narrower integer fields.
export function checkLimit(
  version: TransactionVersion,
  field: keyof TransactionUsage | "instructionAccounts" | "instructionDataBytes",
  actual: number,
  allowed: number,
  code: TransactionErrorCode,
) {
  if (!Number.isSafeInteger(actual) || actual < 0)
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIMIT", "Invalid " + field, { version, field, actual, allowed });
  if (actual > allowed) throw new TransactionCompatibilityError(code, field + " exceeds the v" + version + " limit", { version, field, actual, allowed });
}

/** Check counts already measured by the caller. This does not serialize the transaction. */
export function assertTransactionLimits(usage: TransactionUsage, version: TransactionVersion = 0, maxWireBytes?: number): void {
  const cap = getTransactionLimits(version, maxWireBytes);
  checkLimit(version, "wireBytes", usage.wireBytes, cap.maxWireBytes, "TRANSACTION_TOO_LARGE");
  checkLimit(version, "accountCount", usage.accountCount, cap.maxAccounts, "ACCOUNT_LIMIT_EXCEEDED");
  checkLimit(version, "signatureCount", usage.signatureCount, cap.maxSignatures, "SIGNATURE_LIMIT_EXCEEDED");
  checkLimit(version, "instructionCount", usage.instructionCount, cap.maxInstructions, "INSTRUCTION_LIMIT_EXCEEDED");
}
