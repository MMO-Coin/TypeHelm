import type { LookupSnapshot } from "../lookup-tables.js";
import { matchesLookupHistory } from "./lookup-recovery.js";
import { AccountRole, bytesEqual, type Address } from "@solana/kit";
import { BUDGET } from "../batch-layout.js";
import { bounded, duration } from "../transactions/confirm.js";
import { TransactionCompatibilityError } from "../transactions/errors.js";
import { missingLookupEvidence, matchHistoricalPacket, readTransaction, type HistoricalTransaction } from "../transactions/read.js";
import { receiptFees } from "./fees.js";
import { executionMessageDigest } from "./identity.js";
import type { JournalEntry, JournalFees } from "./journal.js";
import type { HistoryRpc, ReconciliationResult } from "./reconciliation.js";
import type { TransactionIntent } from "./transaction-budget.js";

export type EffectResult = "verified" | "unknown" | "mismatch";
export type VerifyTransactionEffects = (transaction: HistoricalTransaction, signal: AbortSignal) => Promise<EffectResult>;
export type Settlement = { status: "pending" | "disputed" | "failed" | "completed"; paid?: JournalFees };

// A v0 lookup signs table indexes. Compare resolved addresses and effective
// privileges against the original uncompressed application instructions too.
export function matchesIntent(tx: HistoricalTransaction, intent: TransactionIntent, exact = false) {
  if (tx.feePayer !== intent.feePayer || !tx.signerAddresses.includes(intent.authority)) return false;
  const roles = new Map<Address, AccountRole>([[intent.feePayer, AccountRole.WRITABLE_SIGNER]]);
  const app = exact ? intent.instructions : intent.instructions.filter((ix) => ix.programAddress !== BUDGET);
  const actual = exact ? tx.instructions : tx.instructions.filter((ix) => ix.programAddress !== BUDGET);
  for (const ix of app) for (const a of ix.accounts ?? []) roles.set(a.address, (roles.get(a.address) ?? 0) | a.role);
  return (
    actual.length === app.length &&
    app.every((ix, i) => {
      const got = actual[i];
      return (
        got.programAddress === ix.programAddress &&
        bytesEqual(got.data ?? new Uint8Array(), ix.data ?? new Uint8Array()) &&
        (got.accounts?.length ?? 0) === (ix.accounts?.length ?? 0) &&
        (ix.accounts ?? []).every(({ address }, j) => got.accounts?.[j].address === address && got.accounts[j].role === roles.get(address))
      );
    })
  );
}

/** Transport confirmation and application settlement are separate facts.
 * Always recheck the authenticated packet, fees and effects after restart. */
export async function settleTransaction(
  result: ReconciliationResult,
  entry: JournalEntry,
  intent: TransactionIntent,
  rpc: HistoryRpc,
  verifyEffects: VerifyTransactionEffects,
  timeoutMs?: number,
  abortSignal?: AbortSignal,
  exact = false,
  snapshot?: LookupSnapshot,
): Promise<Settlement> {
  if (!("receipt" in result)) return { status: result.status === "unknown" ? "pending" : "disputed" };
  const { receipt } = result;
  const { preparation } = entry.state;
  const quote = entry.fees;
  if (!preparation || !quote) return { status: "disputed" };
  const timeout = duration(timeoutMs ?? 10000);
  let tx: HistoricalTransaction | null;
  try {
    tx = await bounded(timeout, abortSignal, (signal) =>
      readTransaction(rpc, receipt.signature, {
        expectedGenesisHash: intent.genesisHash,
        commitment: receipt.commitment,
        maxSupportedTransactionVersion: receipt.version,
        abortSignal: signal,
      }),
    );
  } catch (error) {
    abortSignal?.throwIfAborted();
    return {
      status:
        !missingLookupEvidence(error) && error instanceof TransactionCompatibilityError && error.code !== "RPC_VERSION_UNSUPPORTED" ? "disputed" : "pending",
    };
  }
  if (!tx || tx.meta?.fee == null) return { status: "pending" };
  let paid: JournalFees;
  try {
    if (
      tx.slot !== receipt.slot ||
      (await executionMessageDigest(tx.messageBytes)) !== preparation.messageDigest ||
      matchHistoricalPacket(tx, { ...preparation, programAddress: intent.programAddress, version: receipt.version }) !== receipt.outcome ||
      !matchesLookupHistory(tx, snapshot) ||
      !matchesIntent(tx, intent, exact)
    )
      return { status: "disputed" };
    paid = receiptFees(tx, "direct", undefined, exact);
  } catch {
    return { status: "disputed" };
  }
  if (
    paid.baseLamports !== quote.baseLamports ||
    paid.priorityLamports !== quote.priorityLamports ||
    paid.tipLamports !== (receipt.outcome === "failed" ? 0n : quote.tipLamports)
  )
    return { status: "disputed", paid };
  if (receipt.outcome === "failed") return { status: "failed", paid };
  try {
    const effect = await bounded(timeout, abortSignal, (signal) => verifyEffects(tx, signal));
    abortSignal?.throwIfAborted();
    if (effect === "verified") return { status: "completed", paid };
    return { status: effect === "mismatch" ? "disputed" : "pending", paid };
  } catch {
    abortSignal?.throwIfAborted();
    return { status: "pending", paid };
  }
}
