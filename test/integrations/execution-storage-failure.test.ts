import { DatabaseSync } from "node:sqlite";
import { it, expect, vi } from "vitest";
import { createTransactionCoordinator as create, resumeTransactionExecution as resume } from "../../src/execution/transaction-coordinator.js";
import { openSqliteOperationStore } from "../../src/execution/sqlite.js";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { leaseFile, operationId } from "../execution-lease.js";
import { transactionExample } from "../transaction-execution.js";
import { qualifySchedules } from "../execution-faults.js";
import { drivers, versions, label, scheduleLabel, perDriverVersion, states } from "../fixtures/production/failure-matrix.js";

for (const version of versions) {
  for (const driver of drivers) {
    const full = process.env.TYPEHELM_FAULT_SWEEP === "1";
    it(
      scheduleLabel(version, driver) + (full ? " full" : " smoke"),
      async () => {
        expect(await qualifySchedules(driver, version, full)).toBe(full ? perDriverVersion : states.length);
      },
      300000,
    );
  }
  it(label(version, "duplicate-worker"), async () => {
    const { open } = leaseFile();
    const a = await open(true),
      b = await open();
    const { options, approve, methods } = await transactionExample(version);
    const owner = a.acquire(operationId, "worker-a")!;
    expect(b.acquire(operationId, "worker-b")).toBeNull();
    const current = await create({ ...options, store: owner.store });
    expect(await current.execute(approve)).toBe("completed");
    owner.release();
    const next = b.acquire(operationId, "worker-b")!;
    await expect(create({ ...options, store: next.store })).rejects.toMatchObject({ code: "OPERATION_ALREADY_BOUND" });
    next.release();
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
  });
  it(label(version, "sqlite-lock"), async () => {
    const { path, track } = leaseFile();
    const store = track(await openSqliteOperationStore(path, { create: true, busyTimeoutMs: 10 }));
    const { options, methods, approve } = await transactionExample(version);
    const c = await create({ ...options, store });
    const prior = await store.read(operationId);
    const peer = track(new DatabaseSync(path));
    peer.exec("BEGIN IMMEDIATE");
    try {
      const start = performance.now();
      await expect(c.execute(approve)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
      expect(performance.now() - start).toBeLessThan(2000);
      expect(await store.read(operationId)).toBe(prior);
      expect(approve).not.toHaveBeenCalled();
      expect(methods.sendTransaction).not.toHaveBeenCalled();
    } finally {
      peer.exec("ROLLBACK");
    }
    expect(await (await resume({ ...options, store }, c.executionId)).execute(approve)).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });
  it(label(version, "corrupt-database"), async () => {
    const { path, track } = leaseFile();
    const store = track(await openSqliteOperationStore(path, { create: true }));
    const { options, approve, methods } = await transactionExample(version);
    const c = await create({ ...options, store });
    await c.prepareExecution();
    const raw = (await store.read(operationId))!;
    const damaged = raw.slice(0, -1);
    expect(await store.compareAndSwap(operationId, raw, damaged)).toBe(true);
    store.close();
    const reopened = track(await openSqliteOperationStore(path));
    const input = { ...options, store: reopened };
    await expect(resume(input, c.executionId)).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
    await expect(create(input)).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
    expect(await reopened.read(operationId)).toBe(damaged);
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    const other = { ...input, operation: { ...input.operation, nonce: 1n } };
    expect(await (await create(other)).execute(approve)).toBe("completed");
    expect(await reopened.read(operationId)).toBe(damaged);
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });
  it(label(version, "lease-expiry"), async () => {
    const { open } = leaseFile();
    const a = await open(true),
      b = await open();
    const { options, methods, approve, control } = await transactionExample(version);
    const now = vi.spyOn(Date, "now").mockReturnValue(1);
    const owner = a.acquire(operationId, "old", 100)!;
    const send = methods.sendTransaction.getMockImplementation()!;
    methods.sendTransaction.mockImplementation((wire) => ({
      send: async () => {
        const signature = await send(wire).send();
        now.mockReturnValue(owner.lease.expiresAt);
        return signature;
      },
    }));
    const old = await create({ ...options, store: owner.store });
    await expect(old.execute(approve)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    const fresh = b.acquire(operationId, "fresh")!;
    const takeover = { ...options, store: fresh.store };
    const journal = await createOperationJournal(fresh.store, options.operation);
    expect(await journal.lookup()).toEqual({ executionId: old.executionId, status: "submitting" });
    control.hide = true;
    const next = await resume(takeover, old.executionId);
    expect(next.status).toBe("pending");
    await expect(create(takeover)).rejects.toMatchObject({ code: "OPERATION_RECONCILIATION_REQUIRED" });
    control.hide = false;
    expect(await next.reconcileExecution()).toBe("completed");
    fresh.release();
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
  });
}
