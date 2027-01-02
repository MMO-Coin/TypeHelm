import { expect, it, vi } from "vitest";
import { createTransactionCoordinator, resumeTransactionExecution } from "../../src/execution/transaction-coordinator.js";
import { acquireExecutionOwnership } from "../../src/execution/ownership.js";
import type { ExecutionLease } from "../../src/execution/lease.js";
import { transactionExample } from "../transaction-execution.js";
import { leaseFile, operationId, worker } from "../execution-lease.js";

it("keeps a committed submitting row across forced worker death and reconciles it once", async () => {
  const { open, path } = leaseFile();
  const db = await open(true);
  const { options, approve, methods, store } = await transactionExample(1);
  // Capture a real submitting envelope after acceptance but before the acknowledgement write.
  const original = await createTransactionCoordinator({
    ...options,
    store: {
      ...store,
      async compareAndSwap(...args) {
        if (methods.sendTransaction.mock.calls.length) throw Error("ack lost");
        return store.compareAndSwap(...args);
      },
    },
  });
  await expect(original.execute(approve)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
  const payload = await store.read(operationId);
  const process = worker(path, "crash");
  await process.ready;
  const reply = process.receive<ExecutionLease>();
  process.child.send({ keys: [operationId], payload });
  const lease = await reply;
  expect(process.child.kill("SIGKILL")).toBe(true);
  await process.exit;
  db.close();
  const restarted = await open();
  const time = vi.spyOn(Date, "now").mockReturnValue(lease.expiresAt - 1);
  expect(restarted.acquire(operationId, "backup")).toBeNull();
  time.mockReturnValue(lease.expiresAt);
  const owner = (await acquireExecutionOwnership(restarted, options.operation, "backup"))!;
  try {
    expect(owner.lease.generation).toBe(lease.generation + 1);
    expect(owner.existing).toEqual({ executionId: original.executionId, status: "submitting" });
    const recovery = await resumeTransactionExecution({ ...options, store: owner.store }, owner.existing!.executionId);
    expect(recovery.status).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
  } finally {
    owner.release();
  }
});
