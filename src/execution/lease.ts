import type { BusinessOperationId } from "./operation.js";
import type { OperationStore } from "./operation-store.js";
import type { BusinessOperationBinding } from "./operation-binding.js";

export const defaultLeaseDurationMs = 30_000;
export const defaultHeartbeatMs = 10_000;

export interface ExecutionLease {
  readonly operationId: BusinessOperationId;
  readonly workerId: string;
  readonly generation: number;
  readonly acquiredAt: number;
  readonly expiresAt: number;
  readonly revision: number;
}
export interface LeaseHandle {
  readonly lease: ExecutionLease;
  /** Scoped to one operation and generation. Closing this view releases ownership. */
  readonly store: OperationStore;
  assertCurrent(): void;
  renew(): ExecutionLease;
  release(): void;
}
export interface ExecutionLeaseStore {
  /** A busy operation returns null. Storage contention raises JOURNAL_UNAVAILABLE. */
  acquire(operationId: BusinessOperationId, workerId: string, durationMs?: number): LeaseHandle | null;
  close(): void;
}

// A driver without atomic set acquisition must never emulate it by taking
// single leases in a loop. Keep the original public lease contract intact.
type Reserve = (operations: readonly BusinessOperationBinding[], workerId: string, durationMs: number) => LeaseHandle | null;
export const reservationDrivers = new WeakMap<ExecutionLeaseStore, Reserve>();
export function validateLease(operationId: BusinessOperationId, workerId: string, durationMs: number) {
  if (
    typeof operationId !== "string" ||
    !/^op:v1:[a-f0-9]{64}$/.test(operationId) ||
    typeof workerId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(workerId) ||
    !Number.isSafeInteger(durationMs) ||
    durationMs < 1 ||
    durationMs > 86_400_000
  )
    throw new RangeError("Invalid execution lease parameters");
}
