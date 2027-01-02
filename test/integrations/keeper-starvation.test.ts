import { describe, it, expect, vi } from "vitest";
import { budget, keeperFixture, paymentJob, observation, latch } from "../keeper.js";

describe("keeper fairness", () => {
  it("puts a near-expiry refund ahead of background history and discards expired unsent work", async () => {
    const { keeper, register } = await keeperFixture();
    const { work, methods } = await paymentJob();
    const time = vi.spyOn(Date, "now").mockReturnValue(100);
    const k = keeper({ concurrency: 1, starvationMs: 1000 });
    const history = { ...observation(1), priority: "background" as const };
    const other = { ...observation(2), priority: "high" as const };
    const refund = { ...work, expiresAt: 150 };
    const expired = { ...observation(3), expiresAt: 160 };
    const id = await register(refund);
    for (const item of [history, other, expired, refund]) {
      await register(item);
      await k.enqueue(item);
    }
    expect(await k.poll(budget)).toEqual([{ id, outcome: "completed" }]);
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(history.run).not.toHaveBeenCalled();
    time.mockReturnValue(160);
    expect(await k.poll(budget)).toMatchObject([{ outcome: "expired" }]);
    expect(expired.run).not.toHaveBeenCalled();
  });
  it("gives an aging background task a turn under sustained critical traffic", async () => {
    const { keeper, register } = await keeperFixture();
    const time = vi.spyOn(Date, "now").mockReturnValue(0);
    const k = keeper({ concurrency: 1, starvationMs: 40 });
    const history = { ...observation(0), priority: "background" as const };
    await register(history);
    await k.enqueue(history);
    for (let i = 1; i <= 4; i++) {
      time.mockReturnValue(i * 10);
      const urgent = { ...observation(i), priority: "critical" as const };
      await register(urgent);
      await k.enqueue(urgent);
      await k.poll(budget);
      if (i < 4) expect(urgent.run).toHaveBeenCalledOnce();
    }
    expect(history.run).toHaveBeenCalledOnce();
  });
  it("holds per-market capacity across database connections and coalesces overlapping polls", async () => {
    const { keeper, open, register } = await keeperFixture();
    const a = keeper({ perMarket: 1, concurrency: 2 }),
      b = keeper({ store: await open(), workerId: "b", perMarket: 1, concurrency: 2 });
    const started = latch(),
      finish = latch();
    const first = { ...observation(1), priority: "critical" as const };
    first.run.mockImplementation(async () => {
      started.resolve();
      await finish.promise;
    });
    const same = observation(2),
      different = observation(3, 43);
    for (const task of [first, same]) {
      await register(task);
      await a.enqueue(task);
    }
    const wave = a.poll(budget);
    expect(a.poll(budget)).toBe(wave);
    await started.promise;
    await register(different);
    await b.enqueue(different);
    try {
      expect(await b.poll(budget)).toHaveLength(1);
      expect(same.run).not.toHaveBeenCalled();
      expect(different.run).toHaveBeenCalledOnce();
    } finally {
      finish.resolve();
      await wave;
    }
    await b.poll(budget);
    expect(same.run).toHaveBeenCalledOnce();
  });
});
