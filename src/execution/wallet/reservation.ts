import { ExecutionError } from "../errors.js";
import type { ExecutionReservation } from "../operation-reservation.js";
import { assertSameOperation } from "../operation-conflict.js";
import { snapshotOperation } from "../operation.js";
import { resumeTransactionExecution, type TransactionCoordinatorOptions } from "../transaction-coordinator.js";
import { executeWalletTransaction } from "./adapter.js";
import type { WalletExecutionOptions } from "./types.js";

/** The host releases the reservation in finally. A possible send can only be observed. */
export async function executeReservedWalletTransaction(
  owner: ExecutionReservation,
  input: Omit<TransactionCoordinatorOptions, "store" | "wallets">,
  wallet?: WalletExecutionOptions,
) {
  owner.assertCurrent();
  const binding = owner.bindings[0];
  assertSameOperation({ ...snapshotOperation(input.operation), operationId: binding.operationId }, binding);
  const { submission } = input;
  const abortSignal = submission.abortSignal ? AbortSignal.any([owner.signal, submission.abortSignal]) : owner.signal;
  const options = { ...input, store: owner.store, operation: binding, submission: { ...submission, abortSignal } };
  if (owner.action === "stopped" || owner.action === "disputed") throw new ExecutionError("RECOVERY_REQUIRED", "Review the stored operation before continuing");
  if (owner.action === "prepare" || owner.action === "fresh-approval") {
    if (!wallet) throw new ExecutionError("RECOVERY_REQUIRED", "Fresh wallet approval required");
    const result = await executeWalletTransaction(options, wallet, owner.existing?.executionId);
    owner.assertCurrent();
    return result;
  }
  if (!owner.existing) throw new ExecutionError("RECOVERY_REQUIRED", "No attempt to reconcile");
  const { executionId } = owner.existing;
  const observed = await resumeTransactionExecution(options, executionId);
  owner.assertCurrent();
  return Object.freeze({ operationId: binding.operationId, executionId, status: observed.status });
}
