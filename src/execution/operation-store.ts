import { isAddress, type Address } from "@solana/kit";
import { ExecutionError } from "./errors.js";
import { executionMessageDigest } from "./identity.js";
import { openIndexedRows } from "./indexeddb.js";
import { unavailable } from "./journal.js";
import type { BusinessOperationId } from "./operation.js";
import type { ExecutionId } from "./types.js";

/** One atomic slot per economic operation. Compare the entire previous value
 * and commit before resolving. Never expose an unconditional release. */
export interface OperationStore {
  read(id: BusinessOperationId): Promise<string | null>;
  compareAndSwap(id: BusinessOperationId, expected: string | null, next: string): Promise<boolean>;
  close(): void;
}

export function createMemoryOperationStore(): OperationStore {
  const rows = new Map<BusinessOperationId, string>();
  let closed = false;
  return {
    async read(id) {
      if (closed) unavailable();
      return rows.get(id) ?? null;
    },
    async compareAndSwap(id, expected, next) {
      if (closed) unavailable();
      if ((rows.get(id) ?? null) !== expected) return false;
      rows.set(id, next);
      return true;
    },
    close() {
      closed = true;
    },
  };
}

/** Use a dedicated database. The schema-1 execution store remains untouched. */
export async function openIndexedDbOperationStore(name = "typehelm-business-operations", factory?: IDBFactory): Promise<OperationStore> {
  if (typeof name !== "string" || !name.trim()) unavailable();
  try {
    const rows = await openIndexedRows<BusinessOperationId>(name, "operations", factory);
    return { read: rows.read, compareAndSwap: rows.compareAndSwap, close: rows.close };
  } catch {
    unavailable();
  }
}

export interface Binding {
  readonly operationId: BusinessOperationId;
  readonly beneficiary: Address;
  readonly executionId: ExecutionId;
  /** Optional pin for generic transaction review and recovery. */
  readonly transactionContext?: string;
  /** Pruning removes the journal payload but retains the duplicate guard. */
  readonly row: string | null;
}

export async function encodeBinding({ operationId, beneficiary, executionId, row, transactionContext }: Binding) {
  // Keep the original five-field envelope byte-identical for existing journals.
  const body = JSON.stringify(
    transactionContext === undefined ? [1, operationId, beneficiary, executionId, row] : [2, operationId, beneficiary, executionId, row, transactionContext],
  );
  return (await executionMessageDigest(new TextEncoder().encode(body))) + ":" + body;
}

export async function readBinding(store: OperationStore, id: BusinessOperationId) {
  let raw: string | null;
  try {
    raw = await store.read(id);
  } catch (error) {
    if (error instanceof ExecutionError) throw error;
    unavailable();
  }
  if (raw === null) return null;
  try {
    if (typeof raw !== "string" || raw.length > 3 * 1024 * 1024) throw Error();
    const [, operationId, beneficiary, executionId, row, transactionContext] = JSON.parse(raw.slice(65));
    const binding: Binding = { operationId, beneficiary, executionId, row, transactionContext };
    if (
      operationId !== id ||
      (transactionContext !== undefined && (typeof transactionContext !== "string" || !/^[a-f0-9]{64}$/.test(transactionContext))) ||
      typeof beneficiary !== "string" ||
      !isAddress(beneficiary) ||
      typeof executionId !== "string" ||
      !/^exec:v1:[0-9a-f]{64}$/.test(executionId) ||
      (row !== null && typeof row !== "string") ||
      (await encodeBinding(binding)) !== raw
    )
      throw Error();
    return { binding, raw };
  } catch {
    throw new ExecutionError("JOURNAL_CORRUPTED", "Invalid operation binding");
  }
}
