import { priorityFeeLamports } from "../compute.js";
import { TransactionCompatibilityError } from "./errors.js";
import { getTransactionLimits } from "./limits.js";
import type { TransactionVersion } from "./types.js";

export type TransactionFeeRequest = Readonly<{
  computeUnitLimit: number;
  /** Base cost from the network for this signer set, including any precompile fees. */
  baseFeeLamports?: bigint;
  maxPriorityFeeLamports?: bigint;
  maxTransactionFeeLamports?: bigint;
}> &
  (
    | { readonly version?: 0; readonly microLamportsPerCU?: bigint; readonly priorityFeeLamports?: never }
    | { readonly version: 1; readonly priorityFeeLamports?: bigint; readonly microLamportsPerCU?: never }
  );

export interface TransactionFeePlan {
  readonly version: TransactionVersion;
  readonly priorityFeeLamports: bigint;
  readonly baseFeeLamports: bigint | null;
  readonly transactionFeeLamports: bigint | null;
}

const MAX_U64 = (1n << 64n) - 1n;

/** Internal only. The proof planner reserves a zero bid of the correct wire
 * width. Price that field after the probe determines the final CU limit. */
export const marketPrice = Symbol("marketPrice");

export function adaptiveTransactionBid(version: TransactionVersion, units: number, price: bigint, cap: bigint) {
  checkedLamports(price, "microLamportsPerCU", version);
  checkedLamports(cap, "maxPriorityFeeLamports", version);
  if (!Number.isSafeInteger(units) || units < 1 || units > getTransactionLimits(version).maxComputeUnits)
    throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Invalid compute limit");
  if (version === 1) {
    const total = (price * BigInt(units) + 999999n) / 1000000n;
    return { version, priorityFeeLamports: total < cap ? total : cap } as const;
  }
  const ceiling = (cap * 1000000n) / BigInt(units);
  return { version, microLamportsPerCU: price < ceiling ? price : ceiling } as const;
}

export function checkedLamports(value: bigint, field: string, version: TransactionVersion): bigint {
  if (typeof value !== "bigint" || value < 0n || value > MAX_U64)
    throw new TransactionCompatibilityError("INVALID_FEE_QUOTE", "Expected unsigned 64-bit " + field, { version, field });
  return value;
}

/** Fixed bids are never silently lowered. A total cap requires a known base fee. */
export function planTransactionFees(input: TransactionFeeRequest): TransactionFeePlan {
  const { version, maxComputeUnits } = getTransactionLimits(input.version);
  const { computeUnitLimit, maxPriorityFeeLamports, maxTransactionFeeLamports } = input;
  if (!Number.isSafeInteger(computeUnitLimit) || computeUnitLimit < 1 || computeUnitLimit > maxComputeUnits)
    throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Invalid computeUnitLimit", { version, field: "computeUnitLimit" });
  if (version === 0 ? input.priorityFeeLamports !== undefined : input.microLamportsPerCU !== undefined)
    throw new TransactionCompatibilityError("INVALID_RESOURCE_CONFIG", "Wrong priority fee units for v" + version, { version });
  let priority: bigint;
  if (version === 0) {
    const price = input.microLamportsPerCU === undefined ? 0n : checkedLamports(input.microLamportsPerCU, "microLamportsPerCU", version);
    try {
      priority = priorityFeeLamports(computeUnitLimit, price);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      throw new TransactionCompatibilityError("INVALID_FEE_QUOTE", "Priority fee exceeds u64", { version });
    }
  } else {
    priority = input.priorityFeeLamports === undefined ? 0n : checkedLamports(input.priorityFeeLamports, "priorityFeeLamports", version);
  }
  const base = input.baseFeeLamports === undefined ? null : checkedLamports(input.baseFeeLamports, "baseFeeLamports", version);
  const total = base === null ? null : checkedLamports(base + priority, "transactionFeeLamports", version);
  function enforce(field: string, actual: bigint, allowed?: bigint) {
    if (allowed !== undefined && actual > checkedLamports(allowed, field, version))
      throw new TransactionCompatibilityError("FEE_CAP_EXCEEDED", "Fee exceeds " + field, { version, field, actual, allowed });
  }
  enforce("maxPriorityFeeLamports", priority, maxPriorityFeeLamports);
  enforce("maxTransactionFeeLamports", total ?? priority, maxTransactionFeeLamports);
  if (maxTransactionFeeLamports !== undefined && total === null)
    throw new TransactionCompatibilityError("FEE_UNAVAILABLE", "Cannot verify the total fee cap without a base fee", { version });
  return Object.freeze({ version, priorityFeeLamports: priority, baseFeeLamports: base, transactionFeeLamports: total });
}
