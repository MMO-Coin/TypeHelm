import { prepareTransaction, verifiedPlan } from "../../transactions/prepare.js";
import { executionMessageDigest } from "../identity.js";
import { transactionBudget } from "../transaction-budget.js";
import { bundleBudget } from "./budget.js";
import { invalid, type BundleIntent } from "./identity.js";
import type { BundleReview, ProtectedBundleOptions } from "./types.js";

export async function planBundle(input: ProtectedBundleOptions, plan: BundleIntent, signal: AbortSignal): Promise<BundleReview> {
  const members: BundleReview["members"][number][] = [];
  const messages = new Set<string>();
  const totals = [];
  for (const { group, intent, executionId, operation, version } of plan.members) {
    const { request, preparation, rpcEvidence, rentLamports = 0n } = group;
    const budget = transactionBudget(intent, version, rentLamports, request.maxTransactionFeeLamports);
    const transaction = await prepareTransaction(
      input.rpc,
      { ...request, maxTransactionFeeLamports: budget.maxTransactionFeeLamports },
      {
        ...preparation,
        expectedGenesisHash: operation.genesisHash,
        rpcEvidence,
        maxPriorityFeeLamports: input.policy.maxPriorityFeeLamports,
        abortSignal: signal,
      },
    );
    const saved = verifiedPlan(transaction);
    saved.protectedChannel = input.relay.channel;
    if (!transaction.signerAddresses.includes(intent.authority)) invalid("Missing bundle authority");
    if (saved.route?.entries.some((e) => e.address === input.tip?.recipient)) invalid("Bundle tip must be static");
    const hash = await executionMessageDigest(transaction.messageBytes);
    if (messages.has(hash)) invalid("Duplicate bundle packet");
    messages.add(hash);
    const quote = budget.quote(transaction);
    totals.push({ network: quote.baseLamports + quote.priorityLamports, priority: quote.priorityLamports });
    members.push(
      Object.freeze({
        executionId,
        operation,
        authority: intent.authority,
        transaction,
        get instructions() {
          return structuredClone(intent.instructions);
        },
      }),
    );
  }
  const budget = bundleBudget(input, totals);
  return Object.freeze({
    intentId: plan.intentId,
    channel: input.relay.channel,
    operations: plan.operations,
    tipRecipient: input.tip?.recipient ?? null,
    budget,
    members: Object.freeze(members),
  });
}
