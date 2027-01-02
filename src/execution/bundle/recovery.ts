import { bounded } from "../../transactions/confirm.js";
import { TransactionCompatibilityError } from "../../transactions/errors.js";
import { missingLookupEvidence, readTransaction, type HistoricalTransaction } from "../../transactions/read.js";
import type { BundleReceipt } from "../delivery/types.js";
import { verifyOrderAndEffects, verifyPacket } from "./effects.js";
import type { BundleIntent } from "./identity.js";
import type { BundleRecord } from "./journal.js";
import type { BundleStatus, ProtectedBundleOptions } from "./types.js";

/** A relay receipt cannot establish chain order, finality or business effects. */
export async function reconcileBundle(
  input: ProtectedBundleOptions,
  plan: BundleIntent,
  record: BundleRecord,
  receipt: BundleReceipt | null,
  signal: AbortSignal,
): Promise<BundleStatus> {
  const txs: HistoricalTransaction[] = [];
  let slot = receipt?.status === "landed" ? receipt.slot : undefined;
  for (const [i, member] of record.members.entries()) {
    try {
      const tx = await bounded(input.timeoutMs ?? 10000, signal, (s) =>
        readTransaction(input.rpc, member.signature, {
          expectedGenesisHash: plan.primary.genesisHash,
          commitment: "finalized",
          maxSupportedTransactionVersion: plan.members[i].version,
          abortSignal: s,
        }),
      );
      if (!tx) continue;
      if (receipt?.status === "rejected" || (slot !== undefined && tx.slot !== slot)) return "disputed";
      slot = tx.slot;
      const result = await verifyPacket(input, plan, record, i, tx);
      if (result === "disputed") return "disputed";
      if (result === "verified") txs.push(tx);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TransactionCompatibilityError && !missingLookupEvidence(error) && error.code !== "RPC_VERSION_UNSUPPORTED") return "disputed";
    }
  }
  if (txs.length !== record.members.length || receipt?.status !== "landed") return "pending";
  try {
    return await verifyOrderAndEffects(input, txs, signal);
  } catch {
    signal.throwIfAborted();
    return "pending";
  }
}
