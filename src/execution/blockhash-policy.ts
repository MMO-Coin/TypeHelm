import { blockHeight, bounded } from "../transactions/confirm.js";
import { TransactionCompatibilityError } from "../transactions/errors.js";
import { prepareTransaction, type TransactionPreparationRpc, type TransactionPreparationOptions, type PreparedTransaction } from "../transactions/prepare.js";
import type { ResourceEstimationRequest } from "../transactions/resources.js";
import type { LandingSettings } from "./rpc-policy.js";

export function expired(error: unknown) {
  return (
    error instanceof TransactionCompatibilityError &&
    (error.code === "BLOCKHASH_EXPIRED" || (error.code === "SIMULATION_FAILED" && error.cause === "BlockhashNotFound"))
  );
}
export async function requireLifetime(plan: PreparedTransaction, rpc: TransactionPreparationRpc, blocks: bigint, timeout: number, signal?: AbortSignal) {
  const height = await bounded(timeout, signal, (s) => blockHeight(plan, rpc, s));
  if (height + blocks > plan.lastValidBlockHeight)
    throw new TransactionCompatibilityError("BLOCKHASH_EXPIRED", "Insufficient remaining blockhash lifetime for review", {
      version: plan.version,
      actual: height,
      allowed: plan.lastValidBlockHeight,
    });
}

export async function prepareForReview(
  rpc: TransactionPreparationRpc,
  request: ResourceEstimationRequest,
  options: TransactionPreparationOptions,
  settings: LandingSettings,
  timeout: number,
  previous?: PreparedTransaction,
) {
  let minimum = options.minContextSlot ?? 0n;
  if (previous && minimum < previous.verificationSlot) minimum = previous.verificationSlot;
  let rejected = previous?.blockhash;
  for (let pass = 0; ; pass++) {
    try {
      const plan = await bounded(timeout, options.abortSignal, (abortSignal) =>
        prepareTransaction(rpc, request, { ...options, minContextSlot: minimum, abortSignal }),
      );
      minimum = plan.verificationSlot;
      if (plan.blockhash === rejected) throw new TransactionCompatibilityError("BLOCKHASH_EXPIRED", "RPC repeated the stale blockhash");
      rejected = plan.blockhash;
      await requireLifetime(plan, rpc, settings.minRemainingBlocks, timeout, options.abortSignal);
      return plan;
    } catch (error) {
      if (pass !== 0 || options.lifetime || !expired(error)) throw error;
    }
  }
}
