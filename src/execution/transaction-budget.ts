import { TransactionCompatibilityError } from "../transactions/errors.js";
import { checkedLamports } from "../transactions/fees.js";
import type { PreparedTransaction } from "../transactions/prepare.js";
import { proofTips } from "./fees.js";
import type { JournalFees } from "./journal.js";
import type { ExecutionIntent } from "./types.js";

export type TransactionIntent = Extract<ExecutionIntent, { kind: "transaction" }>;

function cap(field: string, actual: bigint, allowed: bigint) {
  if (actual > allowed) throw new TransactionCompatibilityError("FEE_CAP_EXCEEDED", "Exceeded " + field, { field, actual, allowed });
}

/** A single packet can be rebroadcast but only incurs one landing fee. The
 * application supplies a bound on program-specific rent and verifies effects. */
export function transactionBudget(intent: TransactionIntent, version: 0 | 1, rentLamports: bigint, packetLimit?: bigint) {
  const { policy } = intent;
  const tipLamports = proofTips(intent.feePayer, intent.instructions);
  checkedLamports(rentLamports, "rentLamports", version);
  cap("maxTipLamports", tipLamports, policy.maxTipLamports);
  cap("maxRentLamports", rentLamports, policy.maxRentLamports);
  const limit = packetLimit === undefined ? policy.maxTotalFeeLamports : checkedLamports(packetLimit, "maxTransactionFeeLamports", version);
  const maxTransactionFeeLamports = limit < policy.maxTotalFeeLamports ? limit : policy.maxTotalFeeLamports;
  function quote(plan: PreparedTransaction): JournalFees {
    const total = plan.transactionFeeLamports;
    if (total === null) throw new TransactionCompatibilityError("FEE_UNAVAILABLE", "Missing transaction fee quote");
    const priorityLamports = plan.resources.priorityFeeLamports;
    cap("maxPriorityFeeLamports", priorityLamports, policy.maxPriorityFeeLamports);
    cap("maxTransactionFeeLamports", total, maxTransactionFeeLamports);
    return Object.freeze({ baseLamports: total - priorityLamports, priorityLamports, tipLamports, rentLamports, refundLamports: 0n });
  }
  return { maxTransactionFeeLamports, quote };
}
