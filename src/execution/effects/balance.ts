import type { HistoricalTransaction } from "../../transactions/read.js";
import type { BalanceObservation, BalanceTarget } from "./types.js";
import { isU64 } from "../../proofs/metadata.js";
import { matchesAsset } from "./token.js";

export function matchesBalance(tx: HistoricalTransaction, target: BalanceTarget, row: BalanceObservation, rent: bigint) {
  const { address, token, before, delta } = target;
  const index = tx.accountKeys.indexOf(address);
  if (index < 0 || !matchesAsset(target, row) || !isU64(row.before.amount) || !isU64(row.after.amount) || row.before.amount !== before) return false;
  const fee = token === null && tx.feePayer === address ? tx.meta!.fee : 0n;
  if (row.after.amount !== before + delta + rent - fee) return false;
  // Authenticated snapshots remain necessary when providers omit transaction metadata.
  for (const phase of ["before", "after"] as const) {
    const start = phase === "before";
    const amount = row[phase].amount;
    if (!token) {
      const native = start ? tx.meta?.preBalances : tx.meta?.postBalances;
      if (native != null && native[index] !== amount) return false;
    } else {
      const tokens = start ? tx.meta?.preTokenBalances : tx.meta?.postTokenBalances;
      if (tokens == null) continue;
      const found = tokens.filter((t) => Number(t.accountIndex) === index);
      if (found.length !== 1) return false;
      const [t] = found;
      if (
        t.mint !== token.mint ||
        (t.owner != null && t.owner !== token.owner) ||
        (t.programId != null && t.programId !== token.program) ||
        t.uiTokenAmount.decimals !== token.decimals ||
        t.uiTokenAmount.amount !== amount.toString()
      )
        return false;
    }
  }
  return true;
}
