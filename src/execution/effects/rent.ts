import type { Address } from "@solana/kit";
import type { EconomicPlan } from "./types.js";
import { isU64 } from "../../proofs/metadata.js";

export function rentDeltas(plan: EconomicPlan) {
  const native = new Set(plan.balances.filter((b) => b.token === null).map((b) => b.address));
  const accounts = new Set<Address>();
  const deltas = new Map<Address, bigint>();
  for (const { account, payer, lamports } of plan.rent ?? []) {
    if (
      !native.has(payer) ||
      !native.has(account) ||
      account === payer ||
      accounts.has(account) ||
      typeof lamports !== "bigint" ||
      lamports === 0n ||
      !isU64(lamports < 0n ? -lamports : lamports)
    )
      throw TypeError("Invalid rent movement");
    accounts.add(account);
    deltas.set(account, (deltas.get(account) ?? 0n) + lamports);
    deltas.set(payer, (deltas.get(payer) ?? 0n) - lamports);
  }
  return deltas;
}
