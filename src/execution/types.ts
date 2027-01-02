import type { Address, Blockhash, Instruction, Signature } from "@solana/kit";
import type { ProofClaim } from "../proofs/claims.js";
import type { CheckpointAccount } from "../proofs/checkpoint.js";
import type { TransactionReceipt, TransactionVersion } from "../transactions/types.js";

declare const executionId: unique symbol;
export type ExecutionId = string & { readonly [executionId]: true };

/** Approved ceilings, independent of the blockhash and current fee quote. */
export interface ExecutionPolicy {
  readonly version: number;
  readonly maxPriorityFeeLamports: bigint;
  readonly maxTotalFeeLamports: bigint;
  readonly maxRentLamports: bigint;
  readonly maxTipLamports: bigint;
  readonly maxTransactions: number;
  readonly maxAttempts: number;
}

export type ExecutionIntent = {
  /** Stable caller reference for this operation, including across restarts. */
  readonly operationId: string;
  readonly genesisHash: string;
  readonly beneficiary: Address;
  readonly feePayer: Address;
  readonly authorityGeneration?: bigint;
  readonly policy: ExecutionPolicy;
} & (
  | { readonly kind: "transaction"; readonly programAddress: Address; readonly authority: Address; readonly instructions: readonly Instruction[] }
  | {
      readonly kind: "claim";
      readonly claim: ProofClaim;
      readonly before?: readonly Instruction[];
      readonly after?: readonly Instruction[];
      readonly sessionNonce?: bigint;
      /** Required for a shortened checkpoint witness. */
      readonly checkpoint?: CheckpointAccount;
    }
);

export type ExecutionStep = "direct" | "publish" | "checkpoint" | "open" | "write" | "advance" | "finish" | "cancel";

/** One version and packet position per attempt. Both counters start at zero. */
export interface ExecutionAttempt {
  readonly executionId: ExecutionId;
  readonly step: ExecutionStep;
  readonly stepIndex: number;
  readonly attempt: number;
  readonly version: TransactionVersion;
}

export interface ExecutionPreparation {
  readonly messageDigest: string;
  readonly blockhash: Blockhash;
  readonly lastValidBlockHeight: bigint;
  readonly verificationSlot: bigint;
}

export type ExecutionReceipt = TransactionReceipt & {
  readonly commitment: "confirmed" | "finalized";
  readonly outcome: "succeeded" | "failed";
};

export type ExecutionStatus =
  | "created"
  | "planned"
  | "prepared"
  | "awaiting-signatures"
  | "signed"
  | "submitting"
  | "submitted"
  | "confirmed"
  | "finalized"
  | "blocked"
  | "unknown"
  | "expired"
  | "reconciling"
  | "failed"
  | "cancelled"
  | "disputed";

export interface ExecutionState extends ExecutionAttempt {
  readonly revision: number;
  readonly status: ExecutionStatus;
  readonly preparation?: ExecutionPreparation;
  readonly signature?: Signature;
  readonly receipt?: ExecutionReceipt;
}

export type ExecutionRecoveryResult =
  { readonly status: "unknown" | "disputed" } | { readonly status: "confirmed" | "finalized" | "failed"; readonly receipt: ExecutionReceipt };

/** Observations from the transaction runtime. An event never authorizes a send. */
export type ExecutionEvent = ExecutionAttempt & { readonly revision: number } & (
    | { readonly status: "planned" | "awaiting-signatures" | "submitting" | "submitted" | "blocked" | "cancelled" | "reconciling" }
    | { readonly status: "prepared"; readonly preparation: ExecutionPreparation }
    | { readonly status: "signed"; readonly signature: Signature; readonly messageDigest: string }
    | { readonly status: "expired"; readonly blockHeight: bigint }
    | ExecutionRecoveryResult
  );
