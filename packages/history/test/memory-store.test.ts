import { expect, it } from "vitest";
import { createMemoryCoverageStore, CoveragePersistence, type CoverageWrite } from "../src/recoveryApi.js";
import { cursorFixture, cursorOptions as options } from "./cursor-fixture.js";
import { error } from "./coverage-fixture.js";

const initial = (): CoverageWrite => ({ partitionId: 0, slot: 0, maxBytes: 32, bytes: Uint8Array.of(1, 2, 3), expected: [null, null] });

it("owns input bytes, returns detached reads and isolates partitions and store instances", async () => {
  const store = createMemoryCoverageStore();
  const change = initial();
  expect(await store.commit(change)).toBe("committed");
  change.bytes.fill(255);
  const result = await store.load(0, 32);
  result[0]!.fill(0);
  expect(await store.load(0, 32)).toEqual([initial().bytes, null]);
  expect(await store.load(1, 32)).toEqual([null, null]);
  expect(await createMemoryCoverageStore().load(0, 32)).toEqual([null, null]);
});

it("compares both slots including the inactive predecessor", async () => {
  const store = createMemoryCoverageStore();
  const write = initial();
  await store.commit(write);
  expect(await store.commit(write)).toBe("duplicate");
  const second = { ...initial(), slot: 1 as const, bytes: Uint8Array.of(4) };
  expect(await store.commit(second)).toBe("conflict");
  expect(await store.commit({ ...second, expected: await store.load(0, 32) })).toBe("committed");
  expect(await store.commit(write)).toBe("conflict");
  expect(await store.commit({ ...second, slot: 0, expected: [null, second.bytes] })).toBe("conflict");
});

it("retains only the last two coherent generations per partition", async () => {
  const store = createMemoryCoverageStore();
  const { tracker, check } = cursorFixture();
  const db = new CoveragePersistence(tracker, options, store);
  let head = await db.load();
  for (const p of [4, 0, 3, 1, 2]) {
    await check(p);
    head = await (await db.begin(head)).commit();
  }
  const slots = await store.load(0, 1 << 20);
  expect(slots.map((s) => JSON.parse(Buffer.from(s!).toString()).payload.generation)).toEqual(["5", "4"]);
  expect((await db.load())?.cursor.complete).toBe(true);
  expect(() => store.load(0, 3)).toThrowError(error("LIMIT_EXCEEDED"));
});

it.each([-1, 10000, 1.2, Infinity, NaN])("rejects invalid store partition %#", (partitionId) => {
  const store = createMemoryCoverageStore();
  expect(() => store.load(partitionId, 32)).toThrowError(error("INVALID_CHECKPOINT_STORE"));
  expect(() => store.commit({ ...initial(), partitionId })).toThrowError(error("INVALID_CHECKPOINT_STORE"));
});
