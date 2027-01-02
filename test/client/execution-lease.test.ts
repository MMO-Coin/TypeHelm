import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, vi } from "vitest";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { acquireExecutionOwnership } from "../../src/execution/ownership.js";
import { openSqliteLeaseStore } from "../../src/execution/node/sqlite-leases.js";
import { openSqliteOperationStore, openSqliteJournal } from "../../src/execution/sqlite.js";
import { deriveBusinessOperationId } from "../../src/execution/operation.js";
import { createTransactionCoordinator as create, resumeTransactionExecution as resume } from "../../src/execution/transaction-coordinator.js";
import { payment, refund } from "../fixtures/production/operations.js";
import { append, example, submitting } from "../execution-journal.js";
import { transactionExample } from "../transaction-execution.js";
import { leaseFile, operationId, lost, unavailable } from "../execution-lease.js";

describe("execution ownership", () => {
  it("renews at ten seconds, never shares one operation and releases explicitly", async () => {
    const { open } = leaseFile();
    const a = await open(true),
      b = await open();
    vi.useFakeTimers({ now: 1000, toFake: ["Date", "setInterval", "clearInterval"] });
    const owner = (await acquireExecutionOwnership(a, refund, "worker-A"))!;
    const first = owner.lease;
    expect(first).toEqual({ operationId, workerId: "worker-A", generation: 1, revision: 1, acquiredAt: 1000, expiresAt: 31000 });
    expect(Object.isFrozen(first)).toBe(true);
    expect(await acquireExecutionOwnership(b, refund, "worker-B")).toBeNull();
    expect(b.acquire(operationId, "worker-A")).toBeNull();
    vi.advanceTimersByTime(40000);
    expect(owner.lease).toMatchObject({ revision: 5, generation: 1, expiresAt: 71000 });
    expect(b.acquire(operationId, "worker-B")).toBeNull();
    owner.release();
    owner.release();
    expect(owner.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(b.acquire(operationId, "worker-A")!.lease).toMatchObject({ generation: 2, revision: 7 });
    expect(() => owner.assertCurrent()).toThrow(expect.objectContaining(lost));
  });
  it("fences expired revisions, stale writes and releases even for a reused worker ID", async () => {
    const { open } = leaseFile();
    const a = await open(true),
      b = await open();
    const time = vi.spyOn(Date, "now").mockReturnValue(500);
    const old = a.acquire(operationId, "one", 100)!;
    const journal = await createOperationJournal(old.store, refund);
    const { intent, attempt } = await payment(operationId);
    const handle = await journal.begin(intent, attempt);
    const raw = await old.store.read(operationId);
    time.mockReturnValue(599);
    expect(old.renew()).toMatchObject({ revision: 2, expiresAt: 699 });
    time.mockReturnValue(698);
    expect(b.acquire(operationId, "other")).toBeNull();
    time.mockReturnValue(699);
    const next = b.acquire(operationId, "one")!;
    expect(next.lease.generation).toBe(2);
    expect(next.lease.revision).toBe(3);
    await expect(append(handle, { status: "planned" })).rejects.toMatchObject(lost);
    await expect(old.store.compareAndSwap(operationId, raw, "stale")).rejects.toMatchObject(lost);
    expect(() => old.renew()).toThrow(expect.objectContaining(lost));
    old.release();
    expect(await next.store.read(operationId)).toBe(raw);
    expect(() => next.assertCurrent()).not.toThrow();
    expect(await next.store.compareAndSwap(operationId, null, "replace")).toBe(false);
  });
  it("isolates operation scopes and rejects malformed lease parameters", async () => {
    const { open } = leaseFile();
    const db = await open(true);
    for (const id of ["", " ", "user:key", "x".repeat(65)]) expect(() => db.acquire(operationId, id)).toThrow(RangeError);
    for (const ms of [0, 0.5, -1, NaN, Infinity, 86400001]) expect(() => db.acquire(operationId, "ok", ms)).toThrow(RangeError);
    await expect(acquireExecutionOwnership(db, refund, "ok", { durationMs: 10, heartbeatMs: 10 })).rejects.toThrow(RangeError);
    const other = await deriveBusinessOperationId({ ...refund, nonce: 888n });
    const owner = db.acquire(operationId, "ok")!;
    expect(db.acquire(other, "ok")).not.toBeNull();
    await expect(owner.store.read(other)).rejects.toMatchObject(lost);
    await expect(owner.store.compareAndSwap(other, null, "bad")).rejects.toMatchObject(lost);
    expect(await owner.store.read(operationId)).toBeNull();
  });
  it("does not revive an observed expired lease after a backward clock jump", async () => {
    const { open } = leaseFile();
    const db = await open(true);
    const time = vi.spyOn(Date, "now").mockReturnValue(1000);
    const owner = db.acquire(operationId, "a", 30)!;
    time.mockReturnValue(999);
    expect(() => db.acquire(operationId, "b")).toThrow(expect.objectContaining(lost));
    time.mockReturnValue(2000);
    expect(() => owner.renew()).toThrow(expect.objectContaining(lost));
    time.mockReturnValue(1010);
    expect(() => db.acquire(operationId, "b")).toThrow(expect.objectContaining(lost));
    time.mockReturnValue(2000);
    expect(db.acquire(operationId, "b")!.lease.generation).toBe(2);
  });
  it("waits through a slow writer and samples the lease clock after the commit", async () => {
    const { path, track } = leaseFile();
    const store = track(await openSqliteLeaseStore(path, { create: true }));
    const writer = new Worker(
      `
      const { parentPort, workerData } = require("node:worker_threads");
      const db = new (require("node:sqlite").DatabaseSync)(workerData);
      db.exec("BEGIN IMMEDIATE");
      parentPort.postMessage("locked");
      setTimeout(() => {
        const beforeCommit = Date.now();
        db.exec("COMMIT");
        db.close();
        parentPort.postMessage(beforeCommit);
      }, 450);
    `,
      { eval: true, workerData: path },
    );
    try {
      await once(writer, "message");
      const released = once(writer, "message");
      const owner = store.acquire(operationId, "contender", 1000)!;
      expect(owner.lease.acquiredAt).toBeGreaterThanOrEqual((await released)[0]);
      expect(owner.lease.generation).toBe(1);
      owner.release();
    } finally {
      await writer.terminate();
    }
  });

  it("stops the heartbeat on database contention and never reuses a lost handle", async () => {
    const { open, track, path } = leaseFile();
    const db = await open(true);
    vi.useFakeTimers({ now: 5000, toFake: ["Date", "setInterval", "clearInterval"] });
    const owner = (await acquireExecutionOwnership(db, refund, "old"))!;
    const lock = track(new DatabaseSync(path));
    lock.exec("BEGIN IMMEDIATE");
    expect(() => db.acquire(operationId, "new")).toThrow(expect.objectContaining(unavailable));
    vi.advanceTimersByTime(10000);
    expect(owner.signal.aborted).toBe(true);
    expect(owner.signal.reason).toMatchObject(unavailable);
    lock.exec("ROLLBACK");
    expect(() => owner.assertCurrent()).toThrow(expect.objectContaining(lost));
    expect(db.acquire(operationId, "new")).toBeNull();
    vi.advanceTimersByTime(20000);
    expect(db.acquire(operationId, "new")!.lease.generation).toBe(2);
  });
  it("migrates v1 only on opt-in, keeps pending rows and disables pre-upgrade writers", async () => {
    const { path, track } = leaseFile();
    const original = track(await openSqliteOperationStore(path, { create: true }));
    const view = await createOperationJournal(original, refund);
    const { intent, attempt } = await payment(operationId);
    await submitting(await view.begin(intent, attempt));
    const raw = await original.read(operationId);
    const plain = track(await openSqliteJournal(path));
    const standalone = await example();
    await plain.begin(standalone.intent, standalone.attempt);
    await expect(openSqliteLeaseStore(path)).rejects.toMatchObject(unavailable);
    const leases = track(await openSqliteLeaseStore(path, { upgrade: true }));
    await expect(original.compareAndSwap(operationId, raw, "stale")).rejects.toMatchObject(unavailable);
    await expect(openSqliteOperationStore(path)).rejects.toMatchObject(unavailable);
    expect(await track(await openSqliteJournal(path)).recover(standalone.executionId)).not.toBeNull();
    const owner = (await acquireExecutionOwnership(leases, refund, "restart"))!;
    try {
      expect(await owner.store.read(operationId)).toBe(raw);
      expect(owner.existing).toEqual({ executionId: attempt.executionId, status: "submitting" });
      const journal = await createOperationJournal(owner.store, refund);
      await expect(journal.begin(intent, attempt)).rejects.toMatchObject({ code: "OPERATION_RECONCILIATION_REQUIRED" });
    } finally {
      owner.release();
    }
  });
  it("blocks a stale wallet prompt and requires a new review on an unsent takeover", async () => {
    const { open } = leaseFile();
    const db = await open(true);
    const { options, approve, methods } = await transactionExample();
    const time = vi.spyOn(Date, "now").mockReturnValue(1);
    const owner = db.acquire(operationId, "one", 100)!;
    const c = await create({ ...options, store: owner.store });
    await c.prepareExecution();
    time.mockReturnValue(101);
    const fresh = db.acquire(operationId, "two")!;
    await expect(c.execute(approve)).rejects.toMatchObject(lost);
    expect(approve).not.toHaveBeenCalled();
    const active = await resume({ ...options, store: fresh.store }, c.executionId);
    expect(active.entry.state.attempt).toBe(1);
    expect(await active.execute(approve)).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });
  it("rechecks ownership if a worker pauses just after the durable submitting marker", async () => {
    const { open } = leaseFile();
    const db = await open(true),
      peer = await open();
    const { options, methods, approve } = await transactionExample();
    const time = vi.spyOn(Date, "now").mockReturnValue(1);
    const owner = db.acquire(operationId, "one", 100)!;
    const write = owner.store.compareAndSwap;
    vi.spyOn(owner.store, "compareAndSwap").mockImplementation(async (id, expected, next) => {
      const committed = await write(id, expected, next);
      const row = JSON.parse(next.slice(65))[4];
      if (committed && JSON.parse(row.slice(65)).events.at(-1)?.status === "submitting") {
        time.mockReturnValue(101);
        expect(peer.acquire(operationId, "two")).not.toBeNull();
      }
      return committed;
    });
    const c = await create({ ...options, store: owner.store });
    await expect(c.execute(approve)).rejects.toMatchObject(lost);
    expect(c.entry.state.status).toBe("submitting");
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it.each([0, 1] as const)("reconciles an accepted v%i packet when ownership changes inside the send", async (version) => {
    const { open } = leaseFile();
    const db = await open(true),
      peer = await open();
    const { options, methods, approve, control } = await transactionExample(version);
    const time = vi.spyOn(Date, "now").mockReturnValue(100);
    const owner = db.acquire(operationId, "one", 100)!;
    const send = methods.sendTransaction.getMockImplementation()!;
    let next: ReturnType<typeof db.acquire> = null;
    methods.sendTransaction.mockImplementation((wire) => ({
      send: async () => {
        const signature = await send(wire).send();
        time.mockReturnValue(200);
        next = peer.acquire(operationId, "two");
        return signature;
      },
    }));
    const c = await create({ ...options, store: owner.store });
    await expect(c.execute(approve)).rejects.toMatchObject(lost);
    expect(c.entry.state.status).toBe("submitting");
    const takeover = { ...options, store: next!.store };
    await expect(create(takeover)).rejects.toMatchObject({ code: "OPERATION_RECONCILIATION_REQUIRED" });
    control.hide = true;
    const resumed = await resume(takeover, c.executionId);
    expect(await resumed.execute(approve)).toBe("pending");
    control.hide = false;
    expect(await resumed.reconcileExecution()).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
  });
});
