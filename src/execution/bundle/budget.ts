import { JITO_TIP_ACCOUNTS } from "../../jito.js";
import { TransactionCompatibilityError } from "../../transactions/errors.js";
import { checkedLamports } from "../../transactions/fees.js";
import { proofTips } from "../fees.js";
import { invalid, type BundleIntent } from "./identity.js";
import type { BundleBudget, ProtectedBundleOptions } from "./types.js";

export function checkTip(input: ProtectedBundleOptions, plan: BundleIntent) {
  const { tip } = input;
  if (tip !== undefined && (!tip || !JITO_TIP_ACCOUNTS.includes(tip.recipient) || checkedLamports(tip.lamports, "bundleTip", 0) < 1000n))
    invalid("Unapproved bundle tip");
  for (const [i, { intent }] of plan.members.entries()) {
    const { feePayer, instructions } = intent;
    const transfers = instructions.filter((ix) => ix.accounts?.some((a) => JITO_TIP_ACCOUNTS.includes(a.address)));
    const expected = i === plan.members.length - 1 ? tip : undefined;
    if (
      JITO_TIP_ACCOUNTS.includes(feePayer) ||
      instructions.some((ix) => JITO_TIP_ACCOUNTS.includes(ix.programAddress)) ||
      transfers.length !== (expected ? 1 : 0) ||
      proofTips(feePayer, instructions) !== (expected?.lamports ?? 0n) ||
      (expected && (transfers[0] !== instructions.at(-1) || transfers[0].accounts?.[1].address !== expected.recipient))
    )
      invalid("Expected only the approved final tip transfer");
  }
}

export function bundleBudget(input: ProtectedBundleOptions, fees: readonly { network: bigint; priority: bigint }[]): BundleBudget {
  const { policy } = input;
  const tipLamports = input.tip?.lamports ?? 0n;
  const rentLamports = input.groups.reduce((n, g) => n + checkedLamports(g.rentLamports ?? 0n, "rentLamports", 0), 0n);
  const networkFeeLamports = fees.reduce((n, f) => n + checkedLamports(f.network, "networkFeeLamports", 0), 0n);
  const priorityFeeLamports = fees.reduce((n, f) => n + checkedLamports(f.priority, "priorityFeeLamports", 0), 0n);
  const totalLamports = networkFeeLamports + tipLamports + rentLamports;
  function cap(field: string, actual: bigint, allowed: bigint) {
    if (actual > allowed) throw new TransactionCompatibilityError("FEE_CAP_EXCEEDED", "Bundle exceeds " + field, { field, actual, allowed });
  }
  cap("maxTotalFeeLamports", totalLamports, policy.maxTotalFeeLamports);
  cap("maxPriorityFeeLamports", priorityFeeLamports, policy.maxPriorityFeeLamports);
  cap("maxRentLamports", rentLamports, policy.maxRentLamports);
  cap("maxTipLamports", tipLamports, policy.maxTipLamports);
  return Object.freeze({ networkFeeLamports, priorityFeeLamports, rentLamports, tipLamports, totalLamports });
}
