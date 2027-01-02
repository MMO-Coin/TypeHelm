import { isAddress, isWritableRole } from "@solana/kit";
import type { HistoricalTransaction } from "../../transactions/read.js";
import { isU64 } from "../../proofs/metadata.js";
import { snapshotOperation, type BusinessOperation } from "../operation.js";
import type { BalanceObservation, BalanceTarget, EconomicPlan, StateChange } from "./types.js";
import { validToken } from "./token.js";
import { rentDeltas } from "./rent.js";

export function sameOperation(a: BusinessOperation, b: BusinessOperation) {
  return (
    a.programAddress === b.programAddress &&
    a.genesisHash === b.genesisHash &&
    a.nonce === b.nonce &&
    a.scope === b.scope &&
    a.subject === b.subject &&
    a.beneficiary === b.beneficiary &&
    a.action === b.action
  );
}
export function balanceKey(b: BalanceObservation | BalanceTarget) {
  return b.address + ":" + (("token" in b ? b.token : b.before.token) === null ? "native" : "token");
}
export const stateKey = (s: StateChange) => s.address + ":" + s.field;
const u128 = (v: bigint) => typeof v === "bigint" && v >= 0n && v < 1n << 128n;
export function validatePlan(plan: EconomicPlan, operation: BusinessOperation) {
  if (!sameOperation(snapshotOperation(plan.operation), operation) || !isU64(plan.feeLamports)) throw TypeError("Invalid economic identity or fee");
  const { balances, fields = [], rent = [] } = plan;
  if (
    !Array.isArray(balances) ||
    !Array.isArray(fields) ||
    !Array.isArray(rent) ||
    balances.length > 512 ||
    fields.length > 512 ||
    rent.length > 256 ||
    new Set(balances.map(balanceKey)).size !== balances.length ||
    new Set(fields.map(stateKey)).size !== fields.length
  )
    throw TypeError("Ambiguous economic coverage");
  for (const b of balances) {
    if (
      !isAddress(b.address) ||
      !isU64(b.before) ||
      typeof b.delta !== "bigint" ||
      !isU64(b.delta < 0n ? -b.delta : b.delta) ||
      (b.token !== null && !validToken(b.token)) ||
      (b.withheldDelta !== undefined && !isU64(b.withheldDelta))
    )
      throw TypeError("Invalid balance target");
  }
  for (const f of fields)
    if (!isAddress(f.address) || !isAddress(f.program) || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(f.field) || !u128(f.before) || !u128(f.after))
      throw TypeError("Invalid state target");
  if (!balances.some((b) => b.delta !== 0n) && !fields.some((f) => f.before !== f.after)) throw TypeError("Missing business movement");
  if (
    operation.action === "proof-claim" &&
    !fields.some((f) => f.address === operation.subject && f.program === operation.programAddress && f.field === "claimed" && f.before === 0n && f.after === 1n)
  )
    throw TypeError("Expected an unclaimed proof record");
  return rentDeltas(plan);
}

export function coveredAccounts(tx: HistoricalTransaction, plan: EconomicPlan) {
  const instructions = tx.instructions.filter((i) => i.programAddress === plan.operation.programAddress);
  const writable = new Set(instructions.flatMap((i) => i.accounts?.filter((a) => isWritableRole(a.role)).map((a) => a.address) ?? []));
  return (
    instructions.length > 0 &&
    plan.balances.every((b) => writable.has(b.address) || (b.address === tx.feePayer && b.token === null && b.delta === 0n)) &&
    (plan.fields ?? []).every((f) => writable.has(f.address))
  );
}
