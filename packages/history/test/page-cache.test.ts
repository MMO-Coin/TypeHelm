import { expect, it, vi } from "vitest";
import { PageCache } from "../src/pageCache.js";

it("refreshes hits and evicts the least recently used page", async () => {
  const cache = new PageCache<number>(2);
  const load = vi.fn(async () => 7);
  for (const n of [0, 1, 0, 2, 0, 1]) expect(await cache.get(n, load)).toBe(7);
  expect(load).toHaveBeenCalledTimes(4);
  expect(cache.stats()).toEqual({ activePages: 2, loadingPages: 0 });
});
it("coalesces concurrent readers, counts pending pages and evicts a ready page before a pending one", async () => {
  const cache = new PageCache<number>(2);
  let release!: (n: number) => void;
  const slow = vi.fn(
    () =>
      new Promise<number>((resolve) => {
        release = resolve;
      }),
  );
  const first = cache.get(0, slow),
    second = cache.get(0, slow);
  await cache.get(1, async () => 1);
  expect(cache.stats()).toEqual({ activePages: 2, loadingPages: 1 });
  expect(await cache.get(2, async () => 2)).toBe(2);
  release(8);
  expect(await Promise.all([first, second])).toEqual([8, 8]);
  expect(slow).toHaveBeenCalledTimes(1);
});
it("releases failed loads without poisoning unrelated waiters or retries", async () => {
  const cache = new PageCache<number>(1);
  const failure = new Error("read");
  const get = () =>
    cache.get(1, async () => {
      throw failure;
    });
  const wait = Promise.allSettled([get(), get(), cache.get(2, async () => 9)]);
  expect(cache.stats()).toEqual({ activePages: 1, loadingPages: 1 });
  expect(await wait).toEqual([
    { status: "rejected", reason: failure },
    { status: "rejected", reason: failure },
    { status: "fulfilled", value: 9 },
  ]);
  expect(await cache.get(1, async () => 1)).toBe(1);
});
it("keeps storage concurrency within the cap under contention", async () => {
  const cache = new PageCache<number>(2);
  let active = 0,
    peak = 0;
  const keys = Array.from({ length: 24 }, (_, i) => i);
  const values = await Promise.all(
    keys.map((i) =>
      cache.get(i, async () => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        return i;
      }),
    ),
  );
  expect(values).toEqual(keys);
  expect(peak).toBe(2);
});
