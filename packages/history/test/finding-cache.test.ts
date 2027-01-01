import { expect, it } from "vitest";
import { createPagedCoverage, type FindingStore, type FindingLimits } from "../src/recoveryApi.js";
import { accepted, at, countedWindow, error, row } from "./coverage-fixture.js";

const options = { partitionCount: 1, partitionId: 0, evidenceRef: "index", limits: { maxPhysicalPageBytes: 520, maxActivePages: 2 } };
function fixture() {
  const rows = Array.from({ length: 9 }, (_, i) => row(i));
  const objects = new Map<string, Uint8Array>();
  const pages: string[] = [];
  const store: FindingStore = {
    read: (key) => objects.get(key) ?? null,
    write(key, bytes) {
      if (bytes[3] === 80) pages.push(key);
      objects.set(key, bytes);
    },
  };
  return { rows, objects, pages, store, expected: accepted(rows) };
}

it("evicts the least recently read page and writes only changed pages", async () => {
  const { rows, store, pages, objects, expected } = fixture();
  const tracker = await createPagedCoverage(expected, { ...options, store });
  expect(await tracker.flush()).toBeNull();
  for (const i of [0, 1, 3, 4]) await tracker.markRetrieved(rows[i]!);
  expect(tracker.stats()).toEqual({ activePages: 2, dirtyPages: 2, residentBytes: 856, positionsPerPage: 3n });
  expect(objects.size).toBe(0);
  await tracker.getCoverageStatus(at(0n));
  await tracker.getCoverageStatus(at(8n));
  expect(pages).toHaveLength(1);
  expect(new DataView(objects.get(pages[0]!)!.buffer).getBigUint64(37)).toBe(1n);
  expect(tracker.stats().dirtyPages).toBe(1);
  const root = await tracker.flush();
  expect(pages).toHaveLength(2);
  await tracker.markRetrieved(rows[3]!);
  expect(await tracker.flush()).toBe(root);
  expect(pages).toHaveLength(2);
  await tracker.markBlocked(at(3n));
  expect(await tracker.flush()).not.toBe(root);
  expect(pages).toHaveLength(3);
  expect(tracker.getCoverageSummary().retrievedRecords).toBe(4n);
});

it("retains dirty data on failed eviction and rejects missing data on reload", async () => {
  const { rows, store, objects, pages, expected } = fixture();
  const tracker = await createPagedCoverage(expected, { ...options, store, limits: { ...options.limits, maxActivePages: 1 } });
  await tracker.markRetrieved(rows[0]!);
  const write = store.write;
  store.write = async () => {
    throw Error("disk full");
  };
  await expect(tracker.markRetrieved(rows[4]!)).rejects.toThrow("disk full");
  expect(tracker.stats()).toMatchObject({ activePages: 1, dirtyPages: 1 });
  expect(tracker.getCoverageSummary().retrievedRecords).toBe(1n);
  expect((await tracker.getCoverageStatus(at(0n))).record).toBe("retrieved");
  store.write = write;
  await tracker.markRetrieved(rows[4]!);
  await tracker.flush();
  objects.delete(pages[0]!);
  await expect(tracker.getCoverageStatus(at(0n))).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(tracker.stats().activePages).toBe(0);
});

it.each([
  { maxActivePages: 0 },
  { maxActivePages: 33 },
  { maxPhysicalPageBytes: 519 },
  { maxPhysicalPageBytes: 1048577 },
  { maxPhysicalPageBytes: 1048576, maxActivePages: 8, maxTemporaryBytes: 3000000 },
  { maxTemporaryBytes: 1 },
  { maxActivePages: 2 ** 53 },
  { maxPhysicalPageBytes: NaN },
  { diskReserveBytes: 100 },
])("rejects unsafe limits before I/O %o", async (limits) => {
  const { store, objects } = fixture();
  await expect(createPagedCoverage(countedWindow(1n), { ...options, store, limits: limits as FindingLimits })).rejects.toThrow();
  expect(objects.size).toBe(0);
});
