import { createOperationJournal } from "./deduplication.js";
import { ExecutionError } from "./errors.js";
import { openIndexedRows } from "./indexeddb.js";
import type { BusinessOperationId } from "./operation.js";
import { type OperationStore } from "./operation-store.js";
import { snapshotOperation, type BusinessOperation } from "./operation.js";
import type { ExecutionId } from "./types.js";

/** An open queued behind another tab's blocked upgrade may never receive its own blocked event. */
export function openBrowserExecutionStore(
  name = "typehelm-business-operations",
  { timeoutMs = 5000, factory }: { timeoutMs?: number; factory?: IDBFactory } = {},
): Promise<OperationStore> {
  return openObservedBrowserStore(name, () => {}, { timeoutMs, factory });
}

export type BrowserStorageEvent = Readonly<{
  phase: "open" | "read" | "write" | "connection";
  result:
    | "ok"
    | "upgrade"
    | "blocked"
    | "missing-store"
    | "version-change"
    | "closed"
    | "quota"
    | "aborted"
    | "timeout"
    | "denied"
    | "invalidated"
    | "unavailable"
    | "corrupt";
  elapsedMs: number;
}>;

/** Timings and fixed reason codes only. Never expose identifiers, records or exception text. */
export function openObservedBrowserStore(
  name: string,
  observe: (event: BrowserStorageEvent) => void,
  { timeoutMs = 5000, factory }: { timeoutMs?: number; factory?: IDBFactory } = {},
): Promise<OperationStore> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new RangeError("Invalid IndexedDB open timeout");
  const now = () => performance.now();
  const start = now();
  function emit(phase: BrowserStorageEvent["phase"], result: BrowserStorageEvent["result"], since: number) {
    const event = Object.freeze({ phase, result, elapsedMs: Math.max(0, now() - since) });
    queueMicrotask(() => {
      try {
        observe(event);
      } catch {
        /* Diagnostics never affect the transaction. */
      }
    });
  }
  function reason(error: unknown): BrowserStorageEvent["result"] {
    if (error instanceof ExecutionError && error.code === "JOURNAL_CORRUPTED") return "corrupt";
    switch (error instanceof DOMException ? error.name : "") {
      case "QuotaExceededError":
        return "quota";
      case "SecurityError":
      case "NotAllowedError":
        return "denied";
      case "InvalidStateError":
      case "TransactionInactiveError":
        return "invalidated";
      case "AbortError":
        return "aborted";
      default:
        return error === null ? "aborted" : "unavailable";
    }
  }
  function unavailable() {
    return new ExecutionError("JOURNAL_UNAVAILABLE", "Execution journal storage unavailable");
  }
  async function measure<T>(phase: "read" | "write", action: () => Promise<T>) {
    const since = now();
    try {
      const value = await action();
      emit(phase, "ok", since);
      return value;
    } catch (error) {
      emit(phase, reason(error), since);
      if (error instanceof ExecutionError) throw error;
      throw unavailable();
    }
  }
  return new Promise((resolve, reject) => {
    if (typeof name !== "string" || !name.trim()) {
      emit("open", "unavailable", start);
      reject(unavailable());
      return;
    }
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      emit("open", "timeout", start);
      reject(new ExecutionError("JOURNAL_UNAVAILABLE", "Timed out opening the operation database"));
    }, timeoutMs);
    openIndexedRows<BusinessOperationId>(name, "operations", factory, (event) => {
      if (event === "version-change" || event === "closed") {
        emit("connection", event, start);
        return;
      }
      if (done) return;
      emit("open", event, start);
      if (event !== "upgrade") {
        done = true;
        clearTimeout(timer);
        reject(unavailable());
      }
    }).then(
      (rows) => {
        clearTimeout(timer);
        if (done) {
          rows.close();
          return;
        }
        done = true;
        emit("open", "ok", start);
        resolve({
          read: (id) => measure("read", () => rows.read(id)),
          compareAndSwap: (id, before, next) => measure("write", () => rows.compareAndSwap(id, before, next)),
          close: rows.close,
        });
      },
      (error) => {
        clearTimeout(timer);
        if (!done) {
          done = true;
          emit("open", reason(error), start);
          reject(unavailable());
        }
      },
    );
  });
}

/** Inspect a known operation after interruption. Absence is never authorization to start or replace it. */
export async function inspectBrowserExecution(store: OperationStore, input: BusinessOperation, expected?: ExecutionId) {
  const operation = snapshotOperation(input);
  const journal = await createOperationJournal(store, operation);
  try {
    const binding = await journal.lookup();
    if (!binding) return { action: "recovery-required", reason: "missing" } as const;
    if (expected !== undefined && binding.executionId !== expected)
      throw new ExecutionError("EXECUTION_ID_MISMATCH", "Saved operation belongs to another execution");
    if (binding.status === "pruned") return { action: "recovery-required", reason: "pruned" } as const;
    const handle = await journal.recover(binding.executionId);
    if (!handle) return { action: "recovery-required", reason: "missing" } as const;
    return Object.freeze({ action: handle.action, executionId: binding.executionId, state: handle.entry.state });
  } finally {
    journal.close();
  }
}
