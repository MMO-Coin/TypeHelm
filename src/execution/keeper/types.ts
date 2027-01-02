import type { ApproveProofStep, ProofCoordinatorOptions } from "../coordinator.js";
import type { ExecutionLease, ExecutionLeaseStore } from "../lease.js";
import type { BusinessOperation, BusinessOperationId } from "../operation.js";
import type { TransactionCoordinatorOptions } from "../transaction-coordinator.js";
import type { ApproveTransaction } from "../transaction-review.js";

export type KeeperPriority = "critical" | "high" | "normal" | "background";
export interface KeeperTask {
  readonly operation: BusinessOperation;
  readonly kind: "transaction" | "proof" | "read";
  readonly priority?: KeeperPriority;
  /** Absolute Unix milliseconds. Stops new deliveries, never reconciliation. */
  readonly expiresAt?: number;
  /** RPC read slots reserved per poll, including simulation and confirmation. */
  readonly readLimit?: number;
}
export interface KeeperContext {
  readonly signal: AbortSignal;
  /** Meter one application RPC read. Supply the same signal to your transport. */
  read<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T>;
}
type Condition = { eligible: (context: KeeperContext) => Promise<boolean> };
/** Rehydrate from trusted application state. No callbacks, private inputs or
 * signed messages belong in a queue record. */
export type KeeperWork = KeeperTask &
  (
    | { kind: "read"; run: (context: KeeperContext) => Promise<void> }
    | (Condition & { kind: "transaction"; options: Omit<TransactionCoordinatorOptions, "operation" | "store">; approve: ApproveTransaction })
    | (Condition & { kind: "proof"; options: Omit<ProofCoordinatorOptions, "journal" | "operationId">; approve: ApproveProofStep })
  );
export interface KeeperRecord extends Required<Omit<KeeperTask, "expiresAt">> {
  readonly expiresAt?: number;
  readonly id: BusinessOperationId;
  readonly token: string;
  readonly phase: "queued" | "running" | "pending" | "paused";
  readonly since: number;
  readonly due: number;
  readonly failures: number;
  readonly bound: boolean;
}
export interface KeeperLimits {
  readonly concurrency: number;
  readonly perMarket: number;
}
export type KeeperOutcome =
  "completed" | "failed" | "cancelled" | "expired" | "blocked" | "pending" | "ready" | "retry" | "paused" | "deferred" | "interrupted";
export interface KeeperEvent {
  readonly id: BusinessOperationId;
  readonly outcome: KeeperOutcome;
}
export type KeeperUpdate = Pick<KeeperRecord, "phase" | "since" | "due" | "failures">;
export interface KeeperStore {
  readonly leases: ExecutionLeaseStore;
  enqueue(task: KeeperTask, capacity: number): Promise<"added" | "duplicate" | "full">;
  list(): readonly KeeperRecord[];
  claim(record: KeeperRecord, lease: ExecutionLease, limits: KeeperLimits): boolean;
  finish(record: KeeperRecord, lease: ExecutionLease, update: KeeperUpdate | null): void;
  retryPaused(id: BusinessOperationId): boolean;
  close(): void;
}
export interface KeeperOptions {
  readonly store: KeeperStore;
  readonly workerId: string;
  /** Synchronous lookup by economic ID. Do not fetch or submit in this callback. */
  readonly resolve: (id: BusinessOperationId) => KeeperWork;
  readonly concurrency?: number;
  readonly perMarket?: number;
  readonly capacity?: number;
  readonly starvationMs?: number;
  readonly timeoutMs?: number;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxFailures?: number;
}
export interface KeeperBudget {
  readonly reads: number;
  readonly sends: number;
}
