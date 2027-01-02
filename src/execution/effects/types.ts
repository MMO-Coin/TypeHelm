import type { Address, Signature } from "@solana/kit";
import type { BusinessOperation } from "../operation.js";

/** Raw base units. Null identifies native SOL. Token authority is distinct from the program owner. */
export interface TokenIdentity {
  readonly program: Address;
  readonly mint: Address;
  readonly owner: Address;
  readonly decimals: number;
}
export interface BalanceTarget {
  readonly address: Address;
  readonly token: TokenIdentity | null;
  readonly before: bigint;
  /** Business movement excluding network fees and rent. Token amounts are net of any withholding. */
  readonly delta: bigint;
  readonly withheldDelta?: bigint;
}
export interface BalanceSnapshot {
  readonly amount: bigint;
  readonly token: TokenIdentity | null;
  readonly withheld?: bigint;
}
export interface BalanceObservation {
  readonly address: Address;
  readonly before: BalanceSnapshot;
  readonly after: BalanceSnapshot;
}
export interface RentMovement {
  readonly account: Address;
  readonly payer: Address;
  /** Positive for funding, negative for release to the payer. */
  readonly lamports: bigint;
}
export interface StateChange {
  readonly address: Address;
  readonly program: Address;
  readonly field: string;
  readonly before: bigint;
  readonly after: bigint;
}
export interface EconomicPlan {
  readonly operation: BusinessOperation;
  readonly feeLamports: bigint;
  readonly balances: readonly BalanceTarget[];
  readonly rent?: readonly RentMovement[];
  readonly fields?: readonly StateChange[];
}
export interface EconomicObservation {
  readonly operation: BusinessOperation;
  readonly signature: Signature;
  readonly slot: bigint;
  readonly balances: readonly BalanceObservation[];
  readonly fields?: readonly StateChange[];
}
