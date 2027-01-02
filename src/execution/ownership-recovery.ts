import { ExecutionError } from "./errors.js";
import { snapshotOperation } from "./operation.js";
import { assertSameOperation } from "./operation-conflict.js";
import type { ExecutionReservation } from "./operation-reservation.js";
import { createTransactionCoordinator, resumeTransactionExecution, type TransactionCoordinatorOptions } from "./transaction-coordinator.js";
import type { ApproveTransaction } from "./transaction-review.js";

/** An observation-only worker can omit approve. Never replace an uncertain attempt. */
export async function executeReservedTransaction(
  owner: ExecutionReservation,
  input: Omit<TransactionCoordinatorOptions, "store">,
  approve?: ApproveTransaction,
) {
  owner.assertCurrent();
  const binding = owner.bindings[0];
  assertSameOperation({ ...snapshotOperation(input.operation), operationId: binding.operationId }, binding);
  const { submission } = input;
  const abortSignal = submission.abortSignal ? AbortSignal.any([submission.abortSignal, owner.signal]) : owner.signal;
  const options = { ...input, submission: { ...submission, abortSignal }, store: owner.store, operation: binding };
  if (owner.action === "stopped" || owner.action === "disputed")
    throw new ExecutionError("RECOVERY_REQUIRED", "Review the original execution before proceeding");
  const fresh = owner.action === "prepare" || owner.action === "fresh-approval";
  if (fresh && !approve) throw new ExecutionError("RECOVERY_REQUIRED", "A new approval is required");
  const coordinator = owner.existing ? await resumeTransactionExecution(options, owner.existing.executionId) : await createTransactionCoordinator(options);
  owner.assertCurrent();
  if (!fresh || coordinator.status !== "ready") return coordinator.status;
  const status = await coordinator.execute(approve!);
  owner.assertCurrent();
  return status;
}
