import type { RpcHealth } from "./rpc-health.js";
import { observeLanding } from "./confirmation-policy.js";
import { getCompiledTransactionMessageDecoder, type Base64EncodedWireTransaction, type Signature } from "@solana/kit";
import { pause, retryable, retryLimit } from "../swap-retry.js";
import type { RpcCapabilityEvidence } from "../transactions/capabilities.js";
import { bounded, duration } from "../transactions/confirm.js";
import { TransactionCompatibilityError } from "../transactions/errors.js";
import { verifiedPlan, type PreparedTransaction } from "../transactions/prepare.js";
import type { SignedTransaction } from "../transactions/sign.js";
import { checkSubmissionRoute, reserveSubmission, snapshotWire } from "../transactions/submit.js";
import { ExecutionError } from "./errors.js";
import { assertFence } from "./fencing.js";
import { executionMessageDigest } from "./identity.js";
import { liveApproval, type JournalHandle } from "./journal.js";
import { historyReader, type HistoryRpc, type ReconciliationResult } from "./reconciliation.js";

export interface ExecutionRetryOptions {
  readonly rpcEvidence: RpcCapabilityEvidence;
  /** Choose once, before the first send. The protected adapter owns its own preflight. */
  readonly delivery:
    { readonly kind: "rpc" } | { readonly kind: "protected"; readonly send: (wire: Base64EncodedWireTransaction, signal: AbortSignal) => Promise<Signature> };
  readonly witnesses?: readonly HistoryRpc[];
  /** Includes the initial delivery. The approved intent can lower this limit. */
  readonly maxAttempts?: number;
  readonly delayMs?: number;
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
  /** Fresh application evidence for the approved claim record. */
  readonly checkClaim?: (signal: AbortSignal) => Promise<"claimed" | "unclaimed" | "unknown">;
}

const active = new WeakSet<PreparedTransaction>();

/** Opt in only on the original, live signed handle. No API here accepts a
 * replacement blockhash, signer, fee quote or alternate delivery endpoint. */
export async function submitExecutionWithRetry(handle: JournalHandle, plan: PreparedTransaction, signed: SignedTransaction, options: ExecutionRetryOptions) {
  return submitWithPolicy(handle, plan, signed, options);
}
export async function submitWithPolicy(
  handle: JournalHandle,
  plan: PreparedTransaction,
  signed: SignedTransaction,
  options: ExecutionRetryOptions,
  health?: RpcHealth,
) {
  if (active.has(plan)) throw new ExecutionError("EXECUTION_ALREADY_ACTIVE", "Submission in progress");
  active.add(plan);
  try {
    return await deliver(handle, plan, signed, options, health);
  } finally {
    active.delete(plan);
  }
}

async function deliver(handle: JournalHandle, plan: PreparedTransaction, signed: SignedTransaction, options: ExecutionRetryOptions, health?: RpcHealth) {
  const approval = liveApproval(handle);
  const { entry } = handle;
  let { state } = entry;
  const { preparation } = state;
  const { delivery, abortSignal, checkClaim } = options;
  const timeout = duration(options.timeoutMs ?? 10000);
  const delay = duration(options.delayMs ?? 400);
  const limit = Math.min(retryLimit(options.maxAttempts), approval.maxAttempts);
  if (delay > 10000) throw new RangeError("Invalid rebroadcast delay");
  if (state.status !== "signed" || !preparation) throw new ExecutionError("RECOVERY_REQUIRED", "Expected the original signed attempt");
  if (delivery?.kind !== "rpc" && delivery?.kind !== "protected") throw new ExecutionError("INVALID_EXECUTION_INTENT", "Explicit delivery channel required");
  const relay = delivery.kind === "protected" ? delivery.send.bind(delivery) : undefined;
  const { rpc, protectedChannel, delivery: approved } = verifiedPlan(plan);
  if (protectedChannel && (!relay || approved !== delivery)) throw new ExecutionError("INVALID_EXECUTION_INTENT", "Expected the approved protected channel");
  const evidence = { ...options.rpcEvidence, operations: { ...options.rpcEvidence.operations } };
  const lookup = historyReader(
    entry,
    {
      expectedGenesisHash: plan.genesisHash,
      providers: [rpc as HistoryRpc, ...(options.witnesses ?? [])],
      commitment: plan.commitment === "finalized" ? "finalized" : "confirmed",
      timeoutMs: timeout,
      abortSignal,
    },
    health,
  );
  abortSignal?.throwIfAborted();
  const { wire, signature } = await snapshotWire(plan, signed);
  const message = getCompiledTransactionMessageDecoder().decode(plan.messageBytes);
  const programs =
    message.version === 1 ? message.instructionHeaders.map((ix) => ix.programAccountIndex) : message.instructions.map((ix) => ix.programAddressIndex);
  if (
    plan.version !== state.version ||
    signature !== state.signature ||
    plan.feePayer !== approval.feePayer ||
    plan.blockhash !== preparation.blockhash ||
    plan.lastValidBlockHeight !== preparation.lastValidBlockHeight ||
    plan.verificationSlot !== preparation.verificationSlot ||
    (await executionMessageDigest(plan.messageBytes)) !== preparation.messageDigest ||
    !programs.some((index) => message.staticAccounts[index] === entry.programAddress)
  )
    throw new ExecutionError("EXECUTION_ATTEMPT_MISMATCH", "Replacement transaction requires fresh approval");

  let attempts = 0;
  async function read(): Promise<ReconciliationResult> {
    try {
      return await lookup();
    } catch (error) {
      if (!abortSignal?.aborted) throw error;
      return { status: "unknown", reason: "aborted" };
    }
  }
  async function mark(status: "submitting" | "submitted" | "unknown" | "reconciling") {
    state = (await handle.append({ ...state, status })).state;
  }
  async function finish(result: ReconciliationResult) {
    if (state.status === "signed") await mark("submitting");
    if ((state.status === "submitting" || state.status === "unknown") && "receipt" in result) await mark("reconciling");
    if (state.status !== result.status) state = (await handle.append({ ...state, ...result })).state;
    return { ...result, attempts, signature };
  }
  abortSignal?.throwIfAborted();
  verifiedPlan(plan);
  reserveSubmission(plan, { rpc, signature, minSlot: plan.verificationSlot, observed: false });
  let canSend = true;
  let pendingChecks = 0;
  for (;;) {
    if (abortSignal?.aborted) return finish({ status: "unknown", reason: "aborted" });
    const observed = await read();
    if (health && observed.status === "unknown" && (observed.reason !== "absent" || !canSend || attempts >= limit)) {
      // A transient outage before the first send can be retried. After
      // possible submission an inconclusive read can only lead to more reads.
      if (attempts === 0 && observed.reason === "unavailable") {
        if (pendingChecks++ >= health.settings.observationRetries) return finish(observed);
        await pause(health.settings.pollIntervalMs, abortSignal).catch(() => {});
        continue;
      }
      return finish(
        await observeLanding(read, health.settings, abortSignal, observed).catch((error) => {
          if (!abortSignal?.aborted) throw error;
          return { status: "unknown", reason: "aborted" } as const;
        }),
      );
    }
    // Once observed, continue a bounded number of read-only checks. The
    // journal remains available for longer confirmation after this call.
    if (observed.status === "unknown" && observed.reason === "pending" && pendingChecks++ < 3) {
      canSend = false;
      await pause(delay, abortSignal).catch(() => {});
      continue;
    }
    if (observed.status !== "unknown" || observed.reason !== "absent" || !canSend || attempts >= limit) return finish(observed);
    if (approval.claim || checkClaim) {
      const claim = checkClaim ? await bounded(timeout, abortSignal, checkClaim).catch(() => "unknown") : "unknown";
      if (claim === "claimed") {
        const receipt = await read();
        return finish(receipt.status === "unknown" ? { status: "unknown", reason: "claimed" } : receipt);
      }
      if (claim !== "unclaimed") return finish({ status: "unknown", reason: abortSignal?.aborted ? "aborted" : "unavailable" });
    }
    try {
      await bounded(timeout, abortSignal, (signal) => checkSubmissionRoute(plan, evidence, signal, !relay));
    } catch (error) {
      if (error instanceof TransactionCompatibilityError && error.code === "BLOCKHASH_EXPIRED") {
        // No packet left this live handle. Keep the signed journal unsent so
        // the coordinator can require a fresh approval instead of inventing a send.
        if (health && attempts === 0) throw error;
        const late = health ? await observeLanding(read, health.settings, abortSignal) : await read();
        return finish(late.status === "unknown" && late.reason === "absent" ? { status: "unknown", reason: "expired" } : late);
      }
      if (error instanceof TransactionCompatibilityError && error.code === "CLUSTER_MISMATCH") return finish({ status: "disputed" });
      return finish({ status: "unknown", reason: abortSignal?.aborted ? "aborted" : "unavailable" });
    }
    // Each further delivery must first win the journal revision. A concurrent
    // recovery or storage failure stops the loop before any bytes leave.
    await mark(attempts ? "reconciling" : "submitting");
    if (abortSignal?.aborted) return finish({ status: "unknown", reason: "aborted" });
    verifiedPlan(plan);
    // Ownership can expire after the durable send marker. Recheck on each
    // delivery with no asynchronous gap before handing the packet off.
    assertFence(handle);
    let accepted = false;
    let conflicting = false;
    try {
      attempts++;
      const returned = await bounded(timeout, abortSignal, (signal) =>
        relay
          ? relay(wire, signal)
          : rpc.sendTransaction!(wire, {
              encoding: "base64",
              skipPreflight: false,
              preflightCommitment: plan.commitment,
              minContextSlot: plan.verificationSlot,
              maxRetries: 0n,
            }).send({ abortSignal: signal }),
      );
      conflicting = !!health && returned !== signature;
      accepted = returned === signature;
      canSend = accepted;
    } catch (error) {
      canSend = retryable(error);
    }
    if (conflicting) return finish({ status: "disputed" });
    if (attempts === 1 && accepted) await mark("submitted");
    if (canSend && attempts < limit) {
      await mark("unknown");
      await pause(delay * 2 ** (attempts - 1), abortSignal).catch(() => {});
    }
  }
}
