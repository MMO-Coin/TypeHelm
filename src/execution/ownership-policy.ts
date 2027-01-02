import { defaultHeartbeatMs, defaultLeaseDurationMs } from "./lease.js";
import { snapshotOperation, type BusinessOperation, type BusinessOperationId } from "./operation.js";

export interface OwnershipPolicy {
  readonly durationMs?: number;
  readonly heartbeatMs?: number;
  /** The same reviewed P4.4 report must be configured on every worker. */
  readonly migration?: { readonly path: string; readonly digest: string; readonly review?: readonly BusinessOperationId[] };
}

export interface ReservationMembers {
  readonly related?: readonly BusinessOperation[];
}
export function taskMembers(task: { readonly operation: BusinessOperation } & ReservationMembers) {
  return relatedOperations(task.operation, task.related === undefined ? [] : task.related);
}
export function encodeMembers(items: readonly BusinessOperation[]) {
  return JSON.stringify(items, (_, value) => (typeof value === "bigint" ? String(value) : value));
}

export function leaseTiming({ durationMs = defaultLeaseDurationMs, heartbeatMs = defaultHeartbeatMs }: OwnershipPolicy) {
  if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs < 1 || heartbeatMs >= durationMs) throw new RangeError("Heartbeat must be shorter than the lease");
  return { durationMs, heartbeatMs };
}

export function relatedOperations(primary: BusinessOperation, input: readonly BusinessOperation[]) {
  if (!Array.isArray(input) || input.length > 63) throw new RangeError("Expected at most 63 related operations");
  const key = ({ programAddress, scope, subject, action, nonce }: BusinessOperation) => JSON.stringify([programAddress, scope, subject, action, String(nonce)]);
  const keys = new Set([key(primary)]);
  const ordered = Array.from(input, (item) => {
    const operation = snapshotOperation(item);
    const name = key(operation);
    if (primary.genesisHash !== operation.genesisHash || keys.has(name)) throw new RangeError("Duplicate or cross-cluster reservation");
    keys.add(name);
    return { name, operation };
  });
  ordered.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return Object.freeze(ordered.map((row) => row.operation));
}
