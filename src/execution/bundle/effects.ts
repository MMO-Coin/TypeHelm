import { isBlockhash } from "@solana/kit";
import { bounded } from "../../transactions/confirm.js";
import { exactLayout, instructionPolicy } from "../../transactions/instruction-policy.js";
import { matchHistoricalPacket, type HistoricalTransaction } from "../../transactions/read.js";
import { receiptFees } from "../fees.js";
import { executionMessageDigest } from "../identity.js";
import { matchesLookupHistory } from "../lookup-recovery.js";
import { matchesIntent } from "../transaction-recovery.js";
import type { BundleIntent } from "./identity.js";
import type { BundleRecord } from "./journal.js";
import type { BundleStatus, ProtectedBundleOptions } from "./types.js";

export async function verifyPacket(input: ProtectedBundleOptions, plan: BundleIntent, record: BundleRecord, i: number, tx: HistoricalTransaction) {
  const { group, intent, version } = plan.members[i];
  const member = record.members[i];
  const exact = exactLayout(instructionPolicy(group.request));
  if (
    tx.signature !== member.signature ||
    (await executionMessageDigest(tx.messageBytes)) !== member.messageDigest ||
    !matchesLookupHistory(tx, group.request.lookupSnapshot) ||
    !matchesIntent(tx, intent, exact)
  )
    return "disputed";
  const outcome = matchHistoricalPacket(tx, {
    version,
    programAddress: intent.programAddress,
    blockhash: member.blockhash,
    verificationSlot: BigInt(member.verificationSlot),
  });
  if (outcome === "failed") return "disputed";
  if (!outcome || tx.meta?.fee == null) return "pending";
  const fees = receiptFees(tx, "direct", undefined, exact);
  const tip = i === record.members.length - 1 ? (input.tip?.lamports ?? 0n) : 0n;
  return fees.baseLamports + fees.priorityLamports === BigInt(member.network) && fees.priorityLamports === BigInt(member.priority) && fees.tipLamports === tip
    ? "verified"
    : "disputed";
}

export async function verifyOrderAndEffects(input: ProtectedBundleOptions, txs: HistoricalTransaction[], signal: AbortSignal): Promise<BundleStatus> {
  const ms = input.timeoutMs ?? 10000;
  const block = await bounded(ms, signal, (s) =>
    input.rpc
      .getBlock(txs[0].slot, { commitment: "finalized", transactionDetails: "signatures", rewards: false, maxSupportedTransactionVersion: 1 })
      .send({ abortSignal: s }),
  );
  if (!block || !Array.isArray(block.signatures)) return "pending";
  const start = block.signatures.indexOf(txs[0].signature);
  if (
    !isBlockhash(block.blockhash) ||
    start < 0 ||
    txs.some((tx, i) => block.signatures[start + i] !== tx.signature || block.signatures.lastIndexOf(tx.signature) !== start + i)
  )
    return "disputed";
  const effect = await bounded(ms, signal, (s) => input.verifyEffects(Object.freeze(txs), s));
  return effect === "verified" ? "completed" : effect === "mismatch" ? "disputed" : "pending";
}
