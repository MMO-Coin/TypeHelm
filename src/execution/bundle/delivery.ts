import { bounded } from "../../transactions/confirm.js";
import { checkSubmissionRoute } from "../../transactions/submit.js";
import { validateBundleReceipt } from "../delivery/receipt.js";
import type { BundleQuery, BundleReceipt } from "../delivery/types.js";
import { ExecutionError } from "../errors.js";
import type { Base64EncodedWireTransaction } from "@solana/kit";
import type { BundleReview, ProtectedBundleOptions } from "./types.js";

export async function preflight(input: ProtectedBundleOptions, review: BundleReview, signal: AbortSignal) {
  await bounded(input.timeoutMs ?? 10000, signal, async (s) => {
    for (const [i, { transaction }] of review.members.entries()) await checkSubmissionRoute(transaction, input.groups[i].rpcEvidence, s, false);
    const height = await input.rpc.getBlockHeight({ commitment: "confirmed" }).send({ abortSignal: s });
    if (typeof height !== "bigint" || height < 0n || review.members.some((m) => height > m.transaction.lastValidBlockHeight))
      throw new ExecutionError("INVALID_EXECUTION_STATE", "Bundle contains an expired member");
  });
}

export async function relayObservation(
  input: ProtectedBundleOptions,
  query: BundleQuery,
  signal: AbortSignal,
  check: () => void,
  packets?: readonly Base64EncodedWireTransaction[],
): Promise<BundleReceipt | null | "disputed"> {
  try {
    const reply = await bounded(input.timeoutMs ?? 10000, signal, (s) => {
      check();
      return packets ? input.relay.send(query, packets, s) : input.relay.lookup(query, s);
    });
    if (reply === null) return null;
    return validateBundleReceipt(query, reply);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ExecutionError && error.code === "INVALID_EXECUTION_RECEIPT") return "disputed";
    return null;
  }
}

export function combineReceipt(before: BundleReceipt | null, after: BundleReceipt | null | "disputed") {
  if (after === "disputed" || !before) return after;
  if (!after) return before;
  if (before.receiptId !== after.receiptId) return "disputed";
  if (before.status === "landed") {
    if (after.status === "rejected" || (after.status === "landed" && before.slot !== after.slot)) return "disputed";
    return before;
  }
  if (before.status === "rejected") return after.status === "landed" ? "disputed" : before;
  return after;
}
