import type { Base64EncodedWireTransaction, Blockhash, Signature } from "@solana/kit";
import type { BusinessOperationId } from "../operation.js";
import type { TransactionCoordinatorOptions, TransactionExecutionStatus } from "../transaction-coordinator.js";
import type { ExecutionId } from "../types.js";

export interface RelayQuery {
  readonly channel: string;
  readonly signature: Signature;
  readonly operationId: BusinessOperationId;
  readonly executionId: ExecutionId;
}

export interface RelayReceipt extends RelayQuery {
  readonly receiptId: string;
  readonly status: "accepted" | "pending" | "rejected";
}

export interface ProtectedRelay {
  /** Stable, credential-free identifier mapped to a trusted service by the host. */
  readonly channel: string;
  send(query: RelayQuery, packet: Base64EncodedWireTransaction, signal: AbortSignal): Promise<RelayReceipt>;
  lookup(query: RelayQuery, signal: AbortSignal): Promise<RelayReceipt | null>;
}

export type ProtectedOptions = Omit<TransactionCoordinatorOptions, "protectedChannel" | "submission"> & {
  readonly submission: Omit<TransactionCoordinatorOptions["submission"], "delivery" | "maxAttempts">;
};

export interface ProtectedResult {
  readonly executionId: ExecutionId;
  readonly operationId: BusinessOperationId;
  readonly signature: Signature | null;
  readonly status: TransactionExecutionStatus;
  readonly acknowledgement?: RelayReceipt | "disputed";
  readonly relay: "unavailable" | "missing" | "disputed" | RelayReceipt;
}

/** Unix seconds from the application's trusted clock. The upper bound is exclusive. */
export interface AuthorizationWindow {
  readonly notBefore: bigint;
  readonly expiresAt: bigint;
}

export interface AuthorizationReference extends AuthorizationWindow {
  readonly reference: string;
  readonly operationId: BusinessOperationId;
  readonly executionId: ExecutionId;
  readonly channel: string;
  readonly version: 0 | 1;
  readonly packetDigest: string;
  readonly messageDigest: string;
  readonly blockhash: Blockhash;
  readonly lastValidBlockHeight: bigint;
  readonly networkFeeLamports: bigint;
}

/** Implement in a restricted application store. Never use a journal or evidence export for custody. */
export interface PermitStore {
  save(authorization: AuthorizationReference, wire: Base64EncodedWireTransaction, signal: AbortSignal): Promise<void>;
  /** Atomically consume only a matching, still authorized permit. Return null on denial or reuse. */
  take(authorization: AuthorizationReference, signal: AbortSignal): Promise<Base64EncodedWireTransaction | null>;
}

export type PermitAccess = { readonly store: Pick<PermitStore, "take">; readonly now: () => bigint };

export interface BundleQuery {
  readonly channel: string;
  readonly bundleId: string;
  readonly operationId: BusinessOperationId;
  readonly signatures: readonly Signature[];
}
export type BundleReceipt = BundleQuery & { readonly receiptId: string } & (
    { readonly status: "accepted" | "pending" | "rejected" | "duplicate"; readonly slot?: never } | { readonly status: "landed"; readonly slot: bigint }
  );

/** The provider must guarantee ordered all-or-nothing delivery in one slot. */
export interface AtomicBundleRelay {
  readonly channel: string;
  readonly atomic: true;
  send(query: BundleQuery, packets: readonly Base64EncodedWireTransaction[], signal: AbortSignal): Promise<BundleReceipt>;
  lookup(query: BundleQuery, signal: AbortSignal): Promise<BundleReceipt | null>;
}
