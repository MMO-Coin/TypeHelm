import { createOperationJournal } from "./deduplication.js";
import { assertFence, bindFence, lostOwnership } from "./fencing.js";
import { defaultHeartbeatMs, defaultLeaseDurationMs, type ExecutionLeaseStore, type LeaseHandle } from "./lease.js";
import { leaseTiming } from "./ownership-policy.js";
import { deriveBusinessOperationId, snapshotOperation, type BusinessOperation } from "./operation.js";
import type { OperationStore } from "./operation-store.js";

/** Acquire permission to coordinate one operation. An existing binding always
 * goes back through the original coordinator's restart and receipt checks. */
export async function acquireExecutionOwnership(
  leases: ExecutionLeaseStore,
  input: BusinessOperation,
  workerId: string,
  { durationMs = defaultLeaseDurationMs, heartbeatMs = defaultHeartbeatMs } = {},
) {
  leaseTiming({ durationMs, heartbeatMs });
  const operation = snapshotOperation(input);
  const handle = leases.acquire(await deriveBusinessOperationId(operation), workerId, durationMs);
  if (!handle) return null;
  return manageOwnership(handle, operation, heartbeatMs);
}

export async function manageOwnership(handle: LeaseHandle, operation: BusinessOperation, heartbeatMs: number) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setInterval> | undefined;
  function stop(reason?: unknown) {
    clearInterval(timer);
    controller.abort(reason);
  }
  const check = () => {
    if (signal.aborted) lostOwnership();
    try {
      handle.assertCurrent();
    } catch (error) {
      stop(error);
      throw error;
    }
  };
  const release = () => {
    if (signal.aborted) return;
    stop();
    handle.release();
  };
  async function whileOwned<T>(fn: () => Promise<T>) {
    if (signal.aborted) lostOwnership();
    try {
      return await fn();
    } catch (error) {
      stop(error);
      throw error;
    }
  }
  const store = bindFence<OperationStore>(
    {
      read(id) {
        return whileOwned(() => handle.store.read(id));
      },
      compareAndSwap(id, expected, next) {
        return whileOwned(() => handle.store.compareAndSwap(id, expected, next));
      },
      close: release,
    },
    check,
  );
  try {
    const journal = await createOperationJournal(store, operation);
    const existing = await journal.lookup();
    journal.close();
    assertFence(store);
    timer = setInterval(() => {
      try {
        handle.renew();
      } catch (error) {
        stop(error);
      }
    }, heartbeatMs);
    timer.unref?.();
    return Object.freeze({
      store,
      signal,
      existing,
      get lease() {
        return handle.lease;
      },
      assertCurrent: check,
      release,
    });
  } catch (error) {
    release();
    throw error;
  }
}
