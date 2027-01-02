import { ExecutionError } from "./errors.js";
import { pinRecipient } from "./fencing.js";
import { restartAction } from "./journal.js";
import { reservationDrivers, type ExecutionLeaseStore } from "./lease.js";
import { migrationAdmission } from "./migration/apply.js";
import { snapshotOperation, type BusinessOperation } from "./operation.js";
import { bindBusinessOperation } from "./operation-binding.js";
import { manageOwnership } from "./ownership.js";
import { leaseTiming, relatedOperations, type OwnershipPolicy } from "./ownership-policy.js";

/** One approved transaction with a primary journal and additional economic
 * obligations. The host derives the entire set from trusted application state. */
export async function acquireExecutionReservation(
  leases: ExecutionLeaseStore,
  input: BusinessOperation,
  related: readonly BusinessOperation[],
  workerId: string,
  policy: OwnershipPolicy = {},
) {
  const held = await reserveOperations(leases, input, related, workerId, policy, false);
  if (!held) return null;
  const { handle, bindings, operation, heartbeatMs } = held;
  const primary = bindings[0];
  const owner = await manageOwnership(handle, operation, heartbeatMs);
  pinRecipient(owner.store, primary.beneficiary);
  const status = owner.existing?.status;
  const action = status === undefined ? "prepare" : status === "pruned" ? "stopped" : restartAction({ status });
  return Object.freeze({
    ...owner,
    get lease() {
      return owner.lease;
    },
    bindings,
    action,
  });
}

// Bundles own a distinct journal envelope, even for a single economic key.
// Always use the group driver so plain transaction recovery cannot take it over.
export async function reserveOperations(
  leases: ExecutionLeaseStore,
  input: BusinessOperation,
  related: readonly BusinessOperation[],
  workerId: string,
  policy: OwnershipPolicy,
  group: boolean,
) {
  const { durationMs, heartbeatMs } = leaseTiming(policy);
  const operation = snapshotOperation(input);
  const members = [operation, ...relatedOperations(operation, related)];
  const migration = policy.migration;
  const admission = migration && migrationAdmission(migration.path, migration.digest, migration.review);
  const bindings = Object.freeze(await Promise.all(members.map((item) => bindBusinessOperation(item))));
  for (const member of bindings) admission?.check(member.operationId, member.beneficiary);
  const primary = bindings[0];
  const reserve = reservationDrivers.get(leases);
  if ((group || bindings.length > 1) && !reserve) throw new ExecutionError("JOURNAL_UNAVAILABLE", "Atomic reservations require a supported lease store");
  const handle = !group && bindings.length === 1 ? leases.acquire(primary.operationId, workerId, durationMs) : reserve!(bindings, workerId, durationMs);
  return handle ? { handle, bindings, operation, heartbeatMs } : null;
}
export type ExecutionReservation = NonNullable<Awaited<ReturnType<typeof acquireExecutionReservation>>>;
