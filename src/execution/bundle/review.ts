import { bounded } from "../../transactions/confirm.js";
import { verifiedPlan } from "../../transactions/prepare.js";
import { signPreparedTransaction } from "../../transactions/sign.js";
import { snapshotWire } from "../../transactions/submit.js";
import { executionMessageDigest } from "../identity.js";
import { invalid } from "./identity.js";
import type { ApproveBundle, BundleReview, ProtectedBundleOptions } from "./types.js";

export async function signBundle(input: ProtectedBundleOptions, review: BundleReview, approve: ApproveBundle, signal: AbortSignal, check: () => void) {
  const validate = () => {
    check();
    for (const { transaction } of review.members) verifiedPlan(transaction);
  };
  validate();
  const simulation = await bounded(input.timeoutMs ?? 10000, signal, (s) => input.simulateBundle(review, s));
  if (simulation !== "verified") invalid("Joint simulation did not verify the ordered bundle");
  validate();
  const choices = await approve(review, signal);
  validate();
  if (!Array.isArray(choices) || choices.length !== review.members.length || review.members.some((_, i) => !Array.isArray(choices[i])))
    invalid("Expected approval for every bundle member");
  const signers = review.members.map((_, i) => choices[i].slice());
  const packets = [],
    members = [];
  for (const [i, { transaction }] of review.members.entries()) {
    validate();
    const signed = await signPreparedTransaction(transaction, signers[i], { wallets: input.groups[i].wallets, abortSignal: signal });
    const { signature, wire } = await snapshotWire(transaction, signed);
    const messageDigest = await executionMessageDigest(transaction.messageBytes);
    packets.push(wire);
    members.push({
      signature,
      messageDigest,
      blockhash: transaction.blockhash,
      verificationSlot: String(transaction.verificationSlot),
      network: String(transaction.transactionFeeLamports),
      priority: String(transaction.resources.priorityFeeLamports),
    });
  }
  validate();
  return { packets: Object.freeze(packets), members };
}
