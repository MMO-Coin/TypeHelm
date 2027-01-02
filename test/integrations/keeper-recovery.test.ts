import { describe, it, expect, vi } from "vitest";
import { budget, keeperFixture, paymentJob, observation, latch } from "../keeper.js";
import { key } from "../proof-f2.js";

describe("durable keeper recovery", () => {
  it.each([0, 1] as const)("recovers an accepted v%i payment on shutdown with no second signature or send", async (version) => {
    const { keeper, open, store, register } = await keeperFixture();
    const { work, approve, methods, control, verifyEffects } = await paymentJob(version);
    const time = vi.spyOn(Date, "now").mockReturnValue(100);
    const task = { ...work, expiresAt: 200 };
    const original = methods.sendTransaction.getMockImplementation()!;
    const accepted = latch();
    const response = latch();
    methods.sendTransaction.mockImplementation((wire) => ({
      send: async () => {
        const signature = await original(wire).send();
        accepted.resolve();
        await response.promise;
        return signature;
      },
    }));
    const a = keeper();
    const id = await register(task);
    await a.enqueue(task);
    const active = a.poll(budget);
    await Promise.race([
      accepted.promise,
      active.then((events) => {
        throw Error(JSON.stringify(events));
      }),
    ]);
    await a.shutdown();
    expect(await active).toEqual([{ id, outcome: "interrupted" }]);
    expect(store.list()[0]).toMatchObject({ id, phase: "pending", bound: true });
    await expect(a.enqueue(task)).rejects.toThrow();
    response.resolve();
    store.close();
    control.hide = true;
    time.mockReturnValue(500);
    const reopened = await open();
    const b = keeper({ store: reopened, workerId: "restart" });
    expect(await b.enqueue(task)).toBe("duplicate");
    task.eligible.mockResolvedValue(false);
    const observationBudget = { reads: 64, sends: 0 };
    expect(await b.poll(observationBudget)).toEqual([{ id, outcome: "pending" }]);
    expect(await b.poll(budget)).toEqual([]);
    control.hide = false;
    time.mockReturnValue(1500);
    expect(await b.poll(observationBudget)).toEqual([{ id, outcome: "completed" }]);
    expect(approve).toHaveBeenCalledOnce();
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(verifyEffects).toHaveBeenCalledOnce();
    expect(reopened.list()).toHaveLength(0);
  });
  it("does not revive a stale queue claim after a worker disappears", async () => {
    const { store, open, keeper, register } = await keeperFixture();
    const task = observation(66);
    const id = await register(task);
    const time = vi.spyOn(Date, "now").mockReturnValue(100);
    await store.enqueue(task, 10);
    const record = store.list()[0];
    const old = store.leases.acquire(id, "old", 100)!;
    expect(store.claim(record, old.lease, { concurrency: 1, perMarket: 1 })).toBe(true);
    const db = await open();
    const k = keeper({ store: db });
    expect(await k.poll(budget)).toEqual([]);
    time.mockReturnValue(200);
    expect(await k.poll(budget)).toEqual([{ id, outcome: "completed" }]);
    expect(() => store.finish(record, old.lease, null)).toThrow();
    expect(task.run).toHaveBeenCalledOnce();
  });
  it("rechecks missing application effects without approving a replacement", async () => {
    const { store, keeper, register } = await keeperFixture();
    const { work, verifyEffects, approve, methods } = await paymentJob();
    const time = vi.spyOn(Date, "now").mockReturnValue(10);
    const k = keeper();
    await register(work);
    await k.enqueue(work);
    verifyEffects.mockResolvedValueOnce("unknown").mockResolvedValueOnce("mismatch");
    expect(await k.poll(budget)).toMatchObject([{ outcome: "pending" }]);
    time.mockReturnValue(1010);
    expect(await k.poll({ reads: 64, sends: 0 })).toMatchObject([{ outcome: "paused" }]);
    expect(store.list()[0].phase).toBe("paused");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
  });
  it("rejects a changed beneficiary before application work or approval", async () => {
    const { keeper } = await keeperFixture();
    const { work, approve } = await paymentJob();
    const k = keeper({ resolve: () => ({ ...work, operation: { ...work.operation, beneficiary: key(99) } }) });
    await k.enqueue(work);
    expect(await k.poll(budget)).toMatchObject([{ outcome: "paused" }]);
    expect(work.eligible).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
  });
});
