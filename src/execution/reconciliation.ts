import { observeLanding } from "./confirmation-policy.js";
import type { RpcHealth } from "./rpc-health.js";
import { missingLookupEvidence } from "../transactions/read.js";
import type { GetSignatureStatusesApi, Rpc } from "@solana/kit";
import { checkTransactionCluster } from "../transactions/capabilities.js";
import { bounded, duration, readSignatureHistory } from "../transactions/confirm.js";
import { TransactionCompatibilityError } from "../transactions/errors.js";
import { matchHistoricalPacket, readTransaction, type TransactionReadRpc } from "../transactions/read.js";
import { isU64 } from "../proofs/metadata.js";
import { ExecutionError } from "./errors.js";
import { executionMessageDigest } from "./identity.js";
import type { JournalEntry, JournalHandle } from "./journal.js";
import type { ExecutionReceipt, ExecutionRecoveryResult } from "./types.js";

export type HistoryRpc = TransactionReadRpc & Rpc<GetSignatureStatusesApi>;
export interface ReconciliationOptions {
  readonly expectedGenesisHash: string;
  readonly providers: readonly HistoryRpc[];
  readonly commitment?: "confirmed" | "finalized";
  readonly timeoutMs?: number;
  readonly abortSignal?: AbortSignal;
}
export type ReconciliationResult =
  | { status: "unknown"; reason: "absent" | "pending" | "unavailable" | "claimed" | "expired" | "aborted" }
  | { status: "disputed" }
  | Extract<ExecutionRecoveryResult, { receipt: ExecutionReceipt }>;

function agrees(a: ExecutionReceipt, b: ExecutionReceipt) {
  return a.slot === b.slot && a.outcome === b.outcome;
}

/** Keep slot watermarks and any observed inclusion across all polls of a live attempt. */
export function historyReader(entry: JournalEntry, options: ReconciliationOptions, health?: RpcHealth) {
  const { state, genesisHash, programAddress } = entry;
  const { signature, version, preparation } = state;
  const { expectedGenesisHash, abortSignal, commitment = "confirmed" } = options;
  const timeout = duration(options.timeoutMs ?? 10000);
  const providers = [...new Set([...options.providers, ...(health?.settings.observers ?? [])])];
  if (!providers.length || !signature || !preparation || !["confirmed", "finalized"].includes(commitment))
    throw new ExecutionError("INVALID_EXECUTION_STATE", "Expected a signed attempt, commitment and history providers");
  if (expectedGenesisHash !== genesisHash) throw new ExecutionError("EXECUTION_ID_MISMATCH", "Recovery cluster differs from approval");
  const { verificationSlot, blockhash, messageDigest } = preparation;
  const slots = new Map<HistoryRpc, bigint>();
  let seen = !!state.receipt;
  let prior = state.receipt;
  let observedFee: bigint | undefined;
  async function lookup(rpc: HistoryRpc, signal: AbortSignal) {
    await checkTransactionCluster(rpc, expectedGenesisHash, version, signal);
    const { row, contextSlot } = await readSignatureHistory(rpc, signature!, verificationSlot, slots.get(rpc) ?? verificationSlot, signal);
    if (!isU64(contextSlot)) return "unavailable";
    slots.set(rpc, contextSlot);
    if (row) {
      seen = true;
      if (health && !health.observe(row.slot, row.err !== null)) return "disputed";
      if (row.confirmationStatus === null || row.confirmationStatus === "processed") return "pending";
    }
    // Even an empty status cache can have a historical transaction. Verify all
    // signatures, the original message and execution metadata before settling.
    const statusSlot = row?.slot;
    const statusFailed = row?.err !== null;
    const finalized = commitment === "finalized" || prior?.commitment === "finalized";
    const level = row?.confirmationStatus === "finalized" || (!row && finalized) ? "finalized" : "confirmed";
    const read = (commitment: "confirmed" | "finalized") =>
      readTransaction(rpc, signature!, { commitment, expectedGenesisHash, maxSupportedTransactionVersion: version, abortSignal: signal });
    const tx = await read(level);
    if (!tx) {
      // A less recent finalized bank can miss an already confirmed packet.
      // Never use that gap as permission to rebroadcast.
      if (!row && finalized && (await read("confirmed"))) {
        seen = true;
        return "pending";
      }
      if (!row) return "absent";
      return health ? "pending" : "unavailable";
    }
    seen = true;
    if (!isU64(tx.slot) || tx.slot > contextSlot || (await executionMessageDigest(tx.messageBytes)) !== messageDigest) return "disputed";
    const outcome = matchHistoricalPacket(tx, { programAddress, version, verificationSlot, blockhash });
    if (outcome === null) return health ? "pending" : "unavailable";
    if (row && (statusSlot !== tx.slot || statusFailed !== (outcome === "failed"))) return "disputed";
    signal.throwIfAborted();
    const fee = tx.meta?.fee;
    if (fee != null && !isU64(fee)) return "disputed";
    if (health && !health.observe(tx.slot, outcome === "failed", fee)) return "disputed";
    const receipt = { signature: signature!, version, slot: tx.slot, commitment: level, outcome } satisfies ExecutionReceipt;
    return { receipt, fee };
  }
  return async (): Promise<ReconciliationResult> => {
    abortSignal?.throwIfAborted();
    const observations = await Promise.all(
      providers.map(async (rpc) => {
        try {
          return await bounded(timeout, abortSignal, (signal) => lookup(rpc, signal));
        } catch (error) {
          if (health && missingLookupEvidence(error)) return "pending" as const;
          if (
            error instanceof TransactionCompatibilityError &&
            !missingLookupEvidence(error) &&
            [
              "INVALID_LOOKUP_TABLE",
              "CLUSTER_MISMATCH",
              "INVALID_SIGNATURE",
              "INVALID_TRANSACTION_RESPONSE",
              "INVALID_TRANSACTION_WIRE",
              "UNSUPPORTED_TRANSACTION_VERSION",
            ].includes(error.code)
          )
            return "disputed" as const;
          return "unavailable" as const;
        }
      }),
    );
    abortSignal?.throwIfAborted();
    let receipt: ExecutionReceipt | undefined;
    let source: HistoryRpc | undefined;
    let incomplete = false;
    for (const [index, item] of observations.entries()) {
      if (item === "disputed") return { status: "disputed" };
      if (typeof item === "string") continue;
      const { receipt: current, fee } = item;
      if ((receipt && !agrees(receipt, current)) || (prior && !agrees(prior, current))) return { status: "disputed" };
      if (fee != null) {
        if (observedFee !== undefined && observedFee !== fee) return { status: "disputed" };
        observedFee = fee;
      } else if (health || providers.length > 1) incomplete = true;
      if (!receipt || current.commitment === "confirmed") {
        receipt = current;
        source = providers[index];
      }
    }
    if (receipt) prior = receipt;
    if (incomplete) return { status: "unknown", reason: "pending" };
    if (health && source && !observations.includes("pending") && !observations.includes("absent")) {
      // A transport outage is tolerable only with verified history. A missing
      // required witness or an incomplete observed transaction cannot be skipped.
      if (observations.some((item, i) => item === "unavailable" && health.witness(providers[i]))) return { status: "unknown", reason: "unavailable" };
      health.select(source);
    } else if (observations.includes("unavailable")) return { status: "unknown", reason: "unavailable" };
    if (observations.includes("pending") || observations.includes("absent")) return { status: "unknown", reason: seen ? "pending" : "absent" };
    if (!receipt || (commitment === "finalized" && receipt.commitment !== "finalized")) return { status: "unknown", reason: "pending" };
    return { status: receipt.outcome === "failed" ? "failed" : receipt.commitment, receipt: Object.freeze(receipt) };
  };
}

/** A restarted journal provides lookup coordinates only. Never recreate a
 * signing plan or submit a packet from this path. */
export async function reconcileExecution(handle: JournalHandle, options: ReconciliationOptions): Promise<ReconciliationResult> {
  return reconcileWithPolicy(handle, options);
}
export async function reconcileWithPolicy(handle: JournalHandle, options: ReconciliationOptions, health?: RpcHealth): Promise<ReconciliationResult> {
  const { entry } = handle;
  const read = historyReader(entry, options, health);
  let { state } = entry;
  if (!["submitting", "submitted", "unknown", "disputed", "reconciling", "confirmed", "finalized", "failed"].includes(state.status))
    throw new ExecutionError("INVALID_EXECUTION_STATE", "No submission to reconcile");
  options.abortSignal?.throwIfAborted();
  if (["submitting", "submitted", "unknown", "disputed"].includes(state.status)) state = (await handle.append({ ...state, status: "reconciling" })).state;
  const result = health ? await observeLanding(read, health.settings, options.abortSignal) : await read();
  if (state.status === "reconciling" || (state.status === "confirmed" && (result.status === "finalized" || result.status === "disputed")))
    await handle.append({ ...state, ...result });
  return result;
}
