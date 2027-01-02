import type { Address, GetBlockApi, Rpc, TransactionSigner } from "@solana/kit";
import type { PreparedTransaction } from "../../transactions/prepare.js";
import type { HistoricalTransaction } from "../../transactions/read.js";
import type { AtomicBundleRelay, BundleQuery, BundleReceipt } from "../delivery/types.js";
import type { ExecutionLeaseStore } from "../lease.js";
import type { BusinessOperation, BusinessOperationId } from "../operation.js";
import type { OwnershipPolicy } from "../ownership-policy.js";
import type { TransactionCoordinatorOptions } from "../transaction-coordinator.js";
import type { EffectResult } from "../transaction-recovery.js";
import type { ExecutionId, ExecutionPolicy } from "../types.js";

/** One indivisible instruction group per packet, in execution order. */
export type BundleGroup = Pick<
  TransactionCoordinatorOptions,
  "operation" | "authority" | "authorityGeneration" | "request" | "preparation" | "wallets" | "rentLamports"
> & {
  readonly rpcEvidence: TransactionCoordinatorOptions["submission"]["rpcEvidence"];
};
export interface BundleBudget {
  readonly networkFeeLamports: bigint;
  readonly priorityFeeLamports: bigint;
  readonly rentLamports: bigint;
  readonly tipLamports: bigint;
  readonly totalLamports: bigint;
}
export interface BundleReview {
  readonly intentId: string;
  readonly channel: string;
  readonly operations: readonly BusinessOperationId[];
  readonly tipRecipient: Address | null;
  readonly budget: BundleBudget;
  readonly members: readonly {
    readonly executionId: ExecutionId;
    readonly operation: BusinessOperation;
    readonly authority: Address;
    readonly transaction: PreparedTransaction;
    readonly instructions: BundleGroup["request"]["instructions"];
  }[];
}
export type ApproveBundle = (review: BundleReview, signal: AbortSignal) => Promise<readonly (readonly TransactionSigner[])[]>;
export type BundleStatus = "pending" | "disputed" | "completed";
export interface BundleResult extends BundleQuery {
  readonly status: BundleStatus;
  readonly receipt: BundleReceipt | null;
  readonly budget: BundleBudget;
}
export interface ProtectedBundleOptions {
  readonly leases: ExecutionLeaseStore;
  readonly workerId: string;
  readonly ownership?: OwnershipPolicy;
  readonly groups: readonly BundleGroup[];
  readonly related?: readonly BusinessOperation[];
  readonly policy: ExecutionPolicy;
  /** If specified, include this exact static transfer in the final group. */
  readonly tip?: { readonly recipient: Address; readonly lamports: bigint };
  readonly relay: AtomicBundleRelay;
  readonly rpc: TransactionCoordinatorOptions["rpc"] & Rpc<GetBlockApi>;
  readonly abortSignal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Trusted host simulation of the complete ordered sequence on a disposable bank. */
  simulateBundle(review: BundleReview, signal: AbortSignal): Promise<EffectResult>;
  /** Verify all economic effects, including custody, recipients, rent and the tip. */
  verifyEffects(transactions: readonly HistoricalTransaction[], signal: AbortSignal): Promise<EffectResult>;
}
