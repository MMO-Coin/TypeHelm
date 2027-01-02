import { describe, it, expect, vi } from "vitest";
import { budget, keeperFixture, observation, paymentJob, latch } from "../keeper.js";
import { key } from "../proof-f2.js";
import { leaseFile, unavailable } from "../execution-lease.js";
import { openSqliteKeeperStore } from "../../src/execution/node/sqlite-keeper.js";
import { payment, refund } from "../fixtures/production/operations.js";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { submitting } from "../execution-journal.js";
import { acquireExecutionOwnership } from "../../src/execution/ownership.js";

describe("keeper scheduler", () => {
  it("runs one timer loop and interrupts its wait during shutdown", async () => {
    const { keeper, register } = await keeperFixture();
    const task = observation(11);
    const k = keeper();
    await register(task);
    await k.enqueue(task);
    const reported = latch();
    const loop = k.start(budget, 60000, () => reported.resolve());
    expect(k.start(budget)).toBe(loop);
    await reported.promise;
    await k.shutdown();
    await loop;
    expect(task.run).toHaveBeenCalledOnce();
    expect(() => k.poll(budget)).toThrow();
  });
  it("clears never-bound expired payments even with no budget", async () => {
    const { keeper, resolve, store } = await keeperFixture();
    const k = keeper();
    const { work } = await paymentJob();
    await k.enqueue({ ...work, expiresAt: 0 });
    expect(await k.poll({ reads: 0, sends: 0 })).toMatchObject([{ outcome: "expired" }]);
    expect(store.list()).toHaveLength(0);
    expect(resolve).not.toHaveBeenCalled();
  });
  it("pauses a declined review without reopening a wallet", async () => {
    const { keeper, register } = await keeperFixture();
    const k = keeper();
    const { work, approve, methods } = await paymentJob();
    approve.mockRejectedValueOnce(Error("declined"));
    await register(work);
    await k.enqueue(work);
    expect(await k.poll(budget)).toMatchObject([{ outcome: "paused" }]);
    expect(await k.poll(budget)).toEqual([]);
    expect(approve).toHaveBeenCalledOnce();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it("limits coordinator reads and never falls back from a protected send", async () => {
    const { keeper, register } = await keeperFixture();
    const k = keeper();
    const { work, methods } = await paymentJob();
    const send = vi.fn(async () => {
      throw new TypeError("relay unavailable");
    });
    const task = {
      ...work,
      options: { ...work.options, protectedChannel: "private", submission: { ...work.options.submission, delivery: { kind: "protected" as const, send } } },
    };
    await register(task);
    await k.enqueue(task);
    expect(await k.poll({ reads: 63, sends: 1 })).toEqual([]);
    expect(methods.getLatestBlockhash).not.toHaveBeenCalled();
    expect(await k.poll({ reads: 64, sends: 1 })).toMatchObject([{ outcome: "pending" }]);
    expect(send).toHaveBeenCalledOnce();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it("bounds durable admission and deduplicates across connections", async () => {
    const { keeper, open, store, register } = await keeperFixture();
    const a = keeper({ capacity: 1 }),
      b = keeper({ store: await open(), capacity: 1, workerId: "other" });
    const task = observation(1);
    await register(task);
    expect((await Promise.all([a.enqueue(task), b.enqueue(task)])).sort()).toEqual(["added", "duplicate"]);
    expect(await a.enqueue(observation(2))).toBe("full");
    await expect(b.enqueue({ ...task, operation: { ...task.operation, beneficiary: key(66) } })).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    expect(await a.poll(budget)).toMatchObject([{ outcome: "completed" }]);
    expect(task.run).toHaveBeenCalledOnce();
    expect(store.list()).toHaveLength(0);
  });
  it("rejects invalid limits, deadlines and budgets before work", async () => {
    const { keeper, resolve } = await keeperFixture();
    for (const config of [{ capacity: 0 }, { perMarket: -1 }, { concurrency: 1.2 }, { workerId: " " }, { maxBackoffMs: 1 }])
      expect(() => keeper(config)).toThrow(RangeError);
    const k = keeper();
    await expect(k.enqueue({ ...observation(1), expiresAt: NaN })).rejects.toThrow(RangeError);
    await expect(k.poll({ reads: -1, sends: 0 })).rejects.toThrow(RangeError);
    expect(resolve).not.toHaveBeenCalled();
  });
  it("reserves read and send capacity separately and meters application reads", async () => {
    const { keeper, register } = await keeperFixture();
    const k = keeper({ perMarket: 2 });
    const { work, approve, methods } = await paymentJob();
    const call = vi.fn(async () => 1);
    const task = {
      ...observation(2),
      run: async (ctx: import("../../src/execution/keeper/types.js").KeeperContext) => {
        await ctx.read(call);
        await ctx.read(call);
      },
    };
    for (const item of [work, task]) {
      await register(item);
      await k.enqueue(item);
    }
    expect(await k.poll({ reads: 0, sends: 2 })).toEqual([]);
    expect(await k.poll({ reads: 256, sends: 0 })).toMatchObject([{ outcome: "retry" }]);
    expect(call).toHaveBeenCalledOnce();
    expect(approve).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(await k.poll({ reads: 64, sends: 1 })).toMatchObject([{ outcome: "completed" }]);
  });
  it("blocks an invalid oracle before review, then checks it again before signing", async () => {
    const { keeper, register, store } = await keeperFixture();
    const time = vi.spyOn(Date, "now").mockReturnValue(5000);
    const { work, approve, methods } = await paymentJob();
    work.eligible.mockResolvedValueOnce(false);
    const k = keeper();
    await register(work);
    await k.enqueue(work);
    expect(await k.poll(budget)).toMatchObject([{ outcome: "blocked" }]);
    expect(approve).not.toHaveBeenCalled();
    expect(store.list()[0].bound).toBe(false);
    time.mockReturnValue(6000);
    work.eligible.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await k.poll(budget)).toMatchObject([{ outcome: "blocked" }]);
    expect(approve).toHaveBeenCalledOnce();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    time.mockReturnValue(7000);
    expect(await k.poll(budget)).toMatchObject([{ outcome: "completed" }]);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });
  it("uses a capped retry schedule across restart and pauses repeated errors", async () => {
    const { keeper, open, register, store } = await keeperFixture();
    const time = vi.spyOn(Date, "now").mockReturnValue(100);
    const task = observation(7);
    task.run.mockRejectedValue(Error("private rpc credential"));
    const id = await register(task);
    const config = { initialBackoffMs: 100, maxBackoffMs: 150, maxFailures: 3 };
    const a = keeper(config);
    await a.enqueue(task);
    expect(await a.poll(budget)).toMatchObject([{ outcome: "retry" }]);
    expect(store.list()[0]).toMatchObject({ due: 200, failures: 1 });
    await a.shutdown();
    store.close();
    const reopened = await open(),
      b = keeper({ ...config, store: reopened });
    expect(await b.poll(budget)).toEqual([]);
    time.mockReturnValue(200);
    await b.poll(budget);
    expect(reopened.list()[0]).toMatchObject({ due: 350, failures: 2 });
    time.mockReturnValue(350);
    expect(await b.poll(budget)).toMatchObject([{ outcome: "paused" }]);
    time.mockReturnValue(9999);
    expect(await b.poll(budget)).toEqual([]);
    expect(task.run).toHaveBeenCalledTimes(3);
    expect(reopened.retryPaused(id)).toBe(true);
    task.run.mockResolvedValue(undefined);
    expect(await b.poll(budget)).toMatchObject([{ outcome: "completed" }]);
  });
  it("preserves a P3.5 pending envelope on explicit queue upgrade", async () => {
    const { path, open, track } = leaseFile();
    const db = await open(true);
    const owner = (await acquireExecutionOwnership(db, refund, "a"))!;
    const view = await createOperationJournal(owner.store, refund);
    const { intent, attempt } = await payment(view.operationId);
    await submitting(await view.begin(intent, attempt));
    const before = await owner.store.read(view.operationId);
    owner.release();
    db.close();
    await expect(openSqliteKeeperStore(path)).rejects.toMatchObject(unavailable);
    const upgraded = track(await openSqliteKeeperStore(path, { upgrade: true }));
    const next = (await acquireExecutionOwnership(upgraded.leases, refund, "b"))!;
    try {
      expect(next.existing?.status).toBe("submitting");
      expect(await next.store.read(view.operationId)).toBe(before);
      expect(upgraded.list()).toEqual([]);
    } finally {
      next.release();
    }
  });
});
