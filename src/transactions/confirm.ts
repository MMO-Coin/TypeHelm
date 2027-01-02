import type { Commitment, Signature, Rpc, GetSignatureStatusesApi } from "@solana/kit";
import { TransactionCompatibilityError } from "./errors.js";
import type { PreparedTransaction, TransactionPreparationRpc } from "./prepare.js";
import type { TransactionReceipt } from "./types.js";

export interface TransactionConfirmationOptions {
  /** Wall-clock bound for status polling, including RPC calls. Defaults to 60 seconds. */
  readonly confirmationTimeoutMs?: number;
  /** Defaults to 500 ms. */
  readonly pollIntervalMs?: number;
  readonly abortSignal?: AbortSignal;
}

export interface Submission {
  readonly rpc: TransactionPreparationRpc;
  readonly signature: Signature;
  minSlot: bigint;
  observed: boolean;
}

export function duration(ms: number): number {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647) throw new RangeError("Expected a positive timer duration in milliseconds");
  return ms;
}

// Also bound transports that ignore their abort signal, and detach listeners on every exit.
export async function bounded<T>(ms: number, parent: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  parent?.throwIfAborted();
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(new DOMException("Transaction RPC deadline elapsed", "TimeoutError")), ms);
  let cancel: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([run(signal), stopped]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel!);
  }
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

const levels: readonly Commitment[] = ["processed", "confirmed", "finalized"];

export function confirmationPolicy(plan: PreparedTransaction, options: TransactionConfirmationOptions) {
  if (!levels.includes(plan.commitment)) throw new RangeError("Invalid confirmation commitment");
  return {
    confirmationTimeoutMs: duration(options.confirmationTimeoutMs === undefined ? 60000 : options.confirmationTimeoutMs),
    pollIntervalMs: duration(options.pollIntervalMs === undefined ? 500 : options.pollIntervalMs),
    abortSignal: options.abortSignal,
  };
}

export async function blockHeight(plan: PreparedTransaction, rpc: TransactionPreparationRpc, abortSignal: AbortSignal) {
  // Signature status can be ahead of the confirmed or finalized bank. Keep its
  // monotonic slot separate from the minimum slot verified at this commitment.
  const height = await rpc.getBlockHeight({ commitment: plan.commitment, minContextSlot: plan.verificationSlot }).send({ abortSignal });
  abortSignal.throwIfAborted();
  if (typeof height !== "bigint" || height < 0n)
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIFETIME", "Invalid RPC block height", { version: plan.version });
  return height;
}

/** Validate one historical observation without requiring a live prepared plan. */
export async function readSignatureHistory(
  rpc: Partial<Rpc<GetSignatureStatusesApi>>,
  signature: Signature,
  verificationSlot: bigint,
  minSlot: bigint,
  abortSignal: AbortSignal,
) {
  if (!rpc.getSignatureStatuses) throw new Error("Signature status RPC unavailable");
  const { context, value } = await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send({ abortSignal });
  abortSignal.throwIfAborted();
  if (typeof context?.slot !== "bigint" || context.slot < minSlot || !Array.isArray(value) || value.length !== 1)
    throw new Error("Stale or malformed signature status response");
  const row = value[0];
  if (row !== null) {
    if (typeof row?.slot !== "bigint" || row.slot < verificationSlot || row.slot > context.slot) throw new Error("Invalid transaction slot");
    const level = row.confirmationStatus;
    if (level !== null && !levels.includes(level)) throw new Error("Unknown confirmation status");
    // Some adapters omit the deprecated status field. If present, it must agree with err.
    if (row.status !== undefined) {
      const result = row.status;
      if (
        !result ||
        typeof result !== "object" ||
        Object.keys(result).length !== 1 ||
        (row.err === null ? !("Ok" in result) || result.Ok !== null : !("Err" in result) || !result.Err)
      )
        throw new Error("Conflicting signature status and error");
    }
  }
  return { contextSlot: context.slot, row };
}

/** A signature lookup is version independent. Keep the version and commitment bound to the reviewed plan. */
export async function waitForConfirmation(
  plan: PreparedTransaction,
  submission: Submission,
  policy: ReturnType<typeof confirmationPolicy>,
  sendError?: unknown,
): Promise<TransactionReceipt> {
  const { rpc, signature } = submission;
  const { version, commitment, lastValidBlockHeight } = plan;
  const details = { version, signature };
  try {
    return await bounded(policy.confirmationTimeoutMs, policy.abortSignal, async (abortSignal) => {
      const genesis = await rpc.getGenesisHash().send({ abortSignal });
      abortSignal.throwIfAborted();
      if (genesis !== plan.genesisHash) throw new TransactionCompatibilityError("CLUSTER_MISMATCH", "Confirmation endpoint changed cluster", details);
      let expiredAt: bigint | undefined;
      for (;;) {
        abortSignal.throwIfAborted();
        const { contextSlot, row } = await readSignatureHistory(rpc, signature, plan.verificationSlot, submission.minSlot, abortSignal);
        submission.minSlot = contextSlot;
        if (row !== null) {
          const level = row.confirmationStatus;
          submission.observed = true;
          if (level !== null && levels.indexOf(level) >= levels.indexOf(commitment)) {
            if (row.err !== null) {
              if (
                !(typeof row.err === "string" && row.err.length) &&
                !(row.err && typeof row.err === "object" && !Array.isArray(row.err) && Object.keys(row.err).length === 1)
              )
                throw new Error("Malformed transaction error");
              throw new TransactionCompatibilityError("TRANSACTION_FAILED", "Transaction failed on chain", { ...details, slot: row.slot }, { cause: row.err });
            }
            return Object.freeze({ version, signature, slot: row.slot, commitment: level });
          }
        } else if (!submission.observed) {
          // Recheck history after crossing the expiry height. An already landed transaction
          // can still reach the requested commitment after its blockhash expires.
          if (expiredAt !== undefined)
            throw new TransactionCompatibilityError("BLOCKHASH_EXPIRED", "Blockhash expired without an observed signature", {
              ...details,
              actual: expiredAt,
              allowed: lastValidBlockHeight,
            });
          const height = await blockHeight(plan, rpc, abortSignal);
          if (height > lastValidBlockHeight) {
            expiredAt = height;
            continue;
          }
        }
        await pause(policy.pollIntervalMs, abortSignal);
      }
    });
  } catch (error) {
    if (error instanceof TransactionCompatibilityError && error.details.signature === signature) throw error;
    const cause = sendError === undefined ? error : new AggregateError([sendError, error], "Submission and confirmation were inconclusive");
    throw new TransactionCompatibilityError(
      "CONFIRMATION_UNKNOWN",
      "Delivery is uncertain. Check the original signature before taking further action",
      details,
      { cause },
    );
  }
}
