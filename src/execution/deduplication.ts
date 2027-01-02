import { ExecutionError } from "./errors.js";
import { assertRecipient, inheritFence } from "./fencing.js";
import { createExecutionJournal, type ExecutionJournal, type JournalStorage } from "./journal.js";
import { decodeRow } from "./journal-codec.js";
import { operationIntent, snapshotOperation, type BusinessOperation, type BusinessOperationId } from "./operation.js";
import { bindBusinessOperation } from "./operation-binding.js";
import { assertSameBeneficiary } from "./operation-conflict.js";
import { OperationError } from "./operation-errors.js";
import { encodeBinding, readBinding, type OperationStore } from "./operation-store.js";
import type { ExecutionId, ExecutionStatus } from "./types.js";

export interface OperationJournal extends ExecutionJournal {
  readonly operationId: BusinessOperationId;
  /** A local observation, never proof of settlement or authority to sign. */
  lookup(): Promise<Readonly<{ executionId: ExecutionId; status: ExecutionStatus | "pruned" }> | null>;
}

/** Pass the returned operationId as intent.operationId. Each scoped journal
 * borrows the store. Closing a view must not close other operations.
 * Opt-in only: callers must reconcile any legacy attempts before adoption. */
export async function createOperationJournal(
  store: OperationStore,
  input: BusinessOperation,
  options: {
    readonly replaceUnsent?: ExecutionId;
    readonly clock?: () => number;
    readonly transactionContext?: string;
    readonly resumeUnsent?: ExecutionId;
  } = {},
): Promise<OperationJournal> {
  const operation = snapshotOperation(input);
  assertRecipient(store, operation.beneficiary);
  const { replaceUnsent, clock, transactionContext, resumeUnsent } = options;
  if (
    (transactionContext !== undefined && (typeof transactionContext !== "string" || !/^[a-f0-9]{64}$/.test(transactionContext))) ||
    (resumeUnsent !== undefined && (replaceUnsent !== undefined || transactionContext === undefined))
  )
    throw new OperationError("INVALID_OPERATION", "Invalid transaction restart options");
  const { operationId, beneficiary } = await bindBusinessOperation(operation);

  async function current() {
    const saved = await readBinding(store, operationId);
    if (!saved) return null;
    const { binding } = saved;
    assertSameBeneficiary(beneficiary, binding.beneficiary);
    // A plain journal can discover the winning ID after a lost acknowledgement.
    // It cannot CAS a pinned envelope or explicitly replace a pinned operation.
    if ((transactionContext !== undefined || replaceUnsent !== undefined) && binding.transactionContext !== transactionContext)
      throw new OperationError("OPERATION_MISMATCH", "Transaction settings differ from the original operation");
    return saved;
  }
  async function inspect() {
    const saved = await current();
    if (!saved) return null;
    const { executionId, row } = saved.binding;
    const entry = row === null ? null : (await decodeRow(executionId, row)).entry;
    if (entry && (entry.genesisHash !== operation.genesisHash || entry.programAddress !== operation.programAddress))
      throw new ExecutionError("JOURNAL_CORRUPTED", "Operation and journal scopes disagree");
    return { ...saved, entry };
  }
  const prior = await inspect();
  // Explicitly replace only a stopped first step that never crossed the send
  // boundary. Match the exact observed row at commit, even for the same ID.
  let initial: string | null = null;
  let attemptNumber = 0;
  if (resumeUnsent !== undefined) {
    const state = prior?.entry?.state;
    if (!prior || !state || state.executionId !== resumeUnsent || state.step !== "direct" || prior.entry?.proof || prior.entry?.sessionAddress)
      throw new OperationError("OPERATION_MISMATCH", "Missing original direct transaction");
    // Only the pre-delivery states can be replaced. The exact old envelope
    // must still win CAS, including after a competing submit or restart.
    if (["created", "planned", "prepared", "awaiting-signatures", "signed"].includes(state.status)) {
      initial = prior.raw;
      attemptNumber = state.attempt + 1;
    }
  }
  if (replaceUnsent !== undefined) {
    if (!prior || prior.binding.executionId !== replaceUnsent) throw new OperationError("OPERATION_MISMATCH", "Expected the original bound execution");
    const state = prior.entry?.state;
    if (!state || state.stepIndex !== 0 || !["cancelled", "blocked", "expired"].includes(state.status))
      throw new OperationError("OPERATION_RECONCILIATION_REQUIRED", "Only stopped, unsent first steps can be replaced");
    initial = prior.raw;
  }

  // One CAS commits the binding and the original schema-1 journal row. There
  // is no gap between reserving an operation and persisting its execution.
  const storage: JournalStorage = {
    async read(id) {
      const saved = await current();
      return saved?.binding.executionId === id ? saved.binding.row : null;
    },
    async all() {
      const saved = await current();
      if (!saved || saved.binding.row === null) return [];
      return [[saved.binding.executionId, saved.binding.row]];
    },
    async compareAndSwap(executionId, expected, next) {
      const pack = (row: string | null) => encodeBinding({ operationId, beneficiary, executionId, row, transactionContext });
      const before = expected === null ? initial : await pack(expected);
      return store.compareAndSwap(operationId, before, await pack(next));
    },
    close() {},
  };
  inheritFence(storage, store);
  const journal = createExecutionJournal(storage, clock);
  return Object.freeze({
    ...journal,
    operationId,
    async lookup() {
      const saved = await inspect();
      if (!saved) return null;
      return Object.freeze({ executionId: saved.binding.executionId, status: saved.entry?.state.status ?? "pruned" });
    },
    async begin(input, candidate, sessionAddress, proofDigest) {
      const intent = operationIntent(operation, operationId, input);
      const attempt = { ...candidate };
      if (
        transactionContext !== undefined &&
        (intent.kind !== "transaction" || attempt.step !== "direct" || sessionAddress !== undefined || proofDigest !== undefined)
      )
        throw new OperationError("INVALID_OPERATION", "Expected a direct transaction");
      if (resumeUnsent !== undefined && (initial === null || attempt.executionId !== resumeUnsent || attempt.version !== prior?.entry?.state.version))
        throw new OperationError("OPERATION_RECONCILIATION_REQUIRED", "Cannot restart this transaction");
      if (attempt.stepIndex !== 0 || attempt.attempt !== attemptNumber) throw new OperationError("INVALID_OPERATION", "Unexpected first step or attempt");
      try {
        return await journal.begin(intent, attempt, sessionAddress, proofDigest);
      } catch (error) {
        if (!(error instanceof ExecutionError) || error.code !== "EXECUTION_ALREADY_ACTIVE") throw error;
        // Reread after a lost race to surface a changed beneficiary or damage.
        const winner = await inspect();
        const status = winner?.entry?.state.status;
        if (status && ["submitting", "submitted", "unknown", "reconciling", "disputed"].includes(status))
          throw new OperationError("OPERATION_RECONCILIATION_REQUIRED", "Reconcile the bound execution first");
        throw new OperationError("OPERATION_ALREADY_BOUND", "Use the original execution for this operation");
      }
    },
    async nextProof(handle, intent, step) {
      return journal.nextProof(handle, operationIntent(operation, operationId, intent), step);
    },
  } satisfies OperationJournal);
}
