import {
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  isAddress,
  isSignerRole,
  isWritableRole,
  AccountRole,
  type Address,
} from "@solana/kit";
import type { LookupSnapshot } from "../../lookup-tables.js";
import { verifiedPlan } from "../../transactions/prepare.js";
import type { TransactionReview } from "../transaction-review.js";
import type { ExecutionPolicy } from "../types.js";
import type { WalletAmount, WalletChain, WalletEffects, WalletReview } from "./types.js";

export function snapshotEffects(effects: WalletEffects): WalletEffects {
  function amount({ mint, amount }: WalletAmount, signed = false) {
    if ((mint !== null && !isAddress(mint)) || typeof amount !== "bigint" || (!signed && amount < 0n))
      throw new TypeError("Expected a mint or native SOL and a raw integer amount");
    return Object.freeze({ mint, amount });
  }
  return Object.freeze({
    tokenAmounts: Object.freeze(effects.tokenAmounts.map((item) => amount(item))),
    expectedBalanceChanges: Object.freeze(
      effects.expectedBalanceChanges.map((item) => {
        if (!isAddress(item.account)) throw new TypeError("Invalid balance change account");
        return Object.freeze({ account: item.account, ...amount(item, true) });
      }),
    ),
    minimumOutput: effects.minimumOutput === null ? null : amount(effects.minimumOutput),
  });
}

export function walletReview(
  review: TransactionReview,
  chain: WalletChain,
  effects: WalletEffects,
  policy: ExecutionPolicy,
  snapshot?: LookupSnapshot,
): WalletReview {
  const { transaction, fees } = review;
  verifiedPlan(transaction);
  // Use effective privileges from the final, simulated message, including v0 lookups and budget instructions.
  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  const addressesByLookupTableAddress = Object.fromEntries((snapshot?.tables ?? []).map((t) => [t.address, t.keys]));
  const { instructions } = decompileTransactionMessage(compiled, { addressesByLookupTableAddress });
  const programs = new Set<Address>();
  const roles = new Map<Address, AccountRole>([[transaction.feePayer, AccountRole.WRITABLE_SIGNER]]);
  for (const ix of instructions) {
    programs.add(ix.programAddress);
    if (!roles.has(ix.programAddress)) roles.set(ix.programAddress, AccountRole.READONLY);
    for (const account of ix.accounts ?? []) roles.set(account.address, account.role);
  }
  const accounts = Array.from(roles, ([address, role]) => Object.freeze({ address, signer: isSignerRole(role), writable: isWritableRole(role) }));
  const networkFeeLamports = fees.baseLamports + fees.priorityLamports;
  return Object.freeze({
    ...review,
    ...effects,
    chain,
    programAddresses: Object.freeze([...programs]),
    accounts: Object.freeze(accounts),
    networkFeeLamports,
    remaining: Object.freeze({
      networkFeeLamports: policy.maxTotalFeeLamports - networkFeeLamports,
      priorityFeeLamports: policy.maxPriorityFeeLamports - fees.priorityLamports,
      tipLamports: policy.maxTipLamports - fees.tipLamports,
      rentLamports: policy.maxRentLamports - fees.rentLamports,
      transactions: policy.maxTransactions - 1,
    }),
  });
}
