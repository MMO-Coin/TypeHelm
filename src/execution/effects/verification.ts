import { type BusinessOperation } from "../operation.js";
import type { HistoricalTransaction } from "../../transactions/read.js";
import type { EffectResult, VerifyTransactionEffects } from "../transaction-recovery.js";
import type { EconomicObservation, EconomicPlan } from "./types.js";
import { balanceKey, coveredAccounts, sameOperation, stateKey, validatePlan } from "./coverage.js";
import { matchesBalance } from "./balance.js";
import { rentDeltas } from "./rent.js";

export function checkEconomicObservation(tx: HistoricalTransaction, plan: EconomicPlan, row?: EconomicObservation | null): EffectResult {
  if (!row || tx.meta?.fee == null || tx.err === undefined) return "unknown";
  try {
    if (
      tx.err !== null ||
      tx.meta.fee !== plan.feeLamports ||
      row.signature !== tx.signature ||
      row.slot !== tx.slot ||
      !sameOperation(plan.operation, row.operation) ||
      !coveredAccounts(tx, plan)
    )
      return "mismatch";
    const fields = plan.fields ?? [];
    if (!Array.isArray(row.balances) || (row.fields !== undefined && !Array.isArray(row.fields))) return "mismatch";
    if (row.balances.length > plan.balances.length || (row.fields?.length ?? 0) > fields.length) return "mismatch";
    const balances = new Map(row.balances.map((b) => [balanceKey(b), b]));
    const states = new Map((row.fields ?? []).map((f) => [stateKey(f), f]));
    if (balances.size !== row.balances.length || states.size !== (row.fields?.length ?? 0)) return "mismatch";
    const rent = rentDeltas(plan);
    for (const target of plan.balances) {
      const key = balanceKey(target);
      const observed = balances.get(key);
      if (!observed) continue;
      if (!matchesBalance(tx, target, observed, target.token === null ? (rent.get(target.address) ?? 0n) : 0n)) return "mismatch";
      balances.delete(key);
    }
    for (const f of fields) {
      const key = stateKey(f);
      const actual = states.get(key);
      if (!actual) continue;
      if (actual.program !== f.program || actual.before !== f.before || actual.after !== f.after) return "mismatch";
      states.delete(key);
    }
    if (balances.size || states.size) return "mismatch";
    return row.balances.length === plan.balances.length && (row.fields?.length ?? 0) === fields.length ? "verified" : "unknown";
  } catch {
    return "mismatch";
  }
}

const bindings = new WeakMap<VerifyTransactionEffects, BusinessOperation>();
export function matchesEconomicPlan(verify: VerifyTransactionEffects, operation: BusinessOperation) {
  const binding = bindings.get(verify);
  return !binding || sameOperation(binding, operation);
}

/** For a coordinator that already checks the exact signed message. Proof claims also require finalized reconstruction. */
export function createEconomicVerifier(
  input: EconomicPlan,
  read: (tx: HistoricalTransaction, signal: AbortSignal) => Promise<EconomicObservation | "mismatch" | null>,
): VerifyTransactionEffects {
  const plan = structuredClone(input);
  validatePlan(plan, plan.operation);
  if (plan.operation.action === "proof-claim") throw TypeError("Proof claims require createEconomicEvidence");
  const verify: VerifyTransactionEffects = async (tx, signal) => {
    signal.throwIfAborted();
    const row = await read(structuredClone(tx), signal);
    signal.throwIfAborted();
    return row === "mismatch" ? "mismatch" : checkEconomicObservation(tx, plan, row);
  };
  bindings.set(verify, plan.operation);
  return verify;
}
