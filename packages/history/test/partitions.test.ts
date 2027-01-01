import { expect, it } from "vitest";
import { CoveragePartitions, PackedBitmap, type SegmentSnapshot, type SegmentStore } from "../src/coverage.js";
import { resolveExpectedCoverage } from "../src/index.js";
import { at, countedWindow, error, manifest, row } from "./coverage-fixture.js";

it.each([1, 10, 100, 1000, 10000])("covers 300M positions across %i partitions without preallocating segments", (count) => {
  const cache = new CoveragePartitions(countedWindow(300_000_000n), count);
  let next = 0n;
  for (let i = 0; i < count; i++) {
    const part = cache.partition(i);
    if (part.startPosition !== next || part.expectedRecords !== 300_000_000n / BigInt(count)) throw new Error("partition gap at " + i);
    next += part.expectedRecords;
  }
  expect(next).toBe(300_000_000n);
  expect(cache.partitionCount).toBe(count);
  expect(cache.stats()).toEqual({ activePartitions: 0, activeSegments: 0, dirtySegments: 0 });
});

it.each([0, -1, 1.5, NaN, Infinity, 10001, 1n as unknown as number])("rejects invalid partition counts %#", (count) => {
  expect(() => new CoveragePartitions(countedWindow(5n), count)).toThrowError(error("INVALID_LIMIT"));
});

it("requires an accepted manifest with a known total", () => {
  const index = manifest([row(0)]);
  for (const invalid of [countedWindow(null), resolveExpectedCoverage(index), structuredClone(countedWindow(5n))])
    expect(() => new CoveragePartitions(invalid, 1)).toThrowError(error("MISSING_EVIDENCE"));
});

it("balances the remainder and validates position claims before mapping", () => {
  const cache = new CoveragePartitions(countedWindow(11n), 4);
  expect([0, 1, 2, 3].map((id) => cache.partition(id).expectedRecords)).toEqual([3n, 3n, 3n, 2n]);
  for (let p = 0n; p < 11n; p++) {
    const { partitionId, segmentIndex, offset } = cache.locate(at(p));
    expect(cache.partition(partitionId).startPosition + segmentIndex * 65536n + BigInt(offset)).toBe(p);
  }
  expect(() => cache.locate({ manifestRef: "other", position: 1n })).toThrowError(error("CONFLICTING_EVIDENCE"));
  for (const p of [-1n, 11n, 0 as unknown as bigint]) expect(() => cache.locate(at(p))).toThrowError(error("INVALID_RECORD"));
  for (const id of [-1, 0.5, 4]) expect(() => cache.partition(id)).toThrowError(error("INVALID_RECORD"));
});

it("allocates no entries for the empty tail of a large layout", async () => {
  const cache = new CoveragePartitions(countedWindow(3n), 10000);
  expect(cache.locate(at(2n))).toEqual({ partitionId: 2, segmentIndex: 0n, offset: 0 });
  expect(cache.partition(9999)).toEqual({ partitionId: 9999, startPosition: 3n, expectedRecords: 0n, segmentCount: 0n });
  await expect(cache.read(3, 0n)).rejects.toThrowError(error("INVALID_RECORD"));
  await expect(new CoveragePartitions(countedWindow(0n), 1).read(0, 0n)).rejects.toThrowError(error("INVALID_RECORD"));
  expect(cache.stats().activeSegments).toBe(0);
});

it("evicts least recently used clean segments while retaining other entries", async () => {
  const cache = new CoveragePartitions(countedWindow(300_000_000n), 1, { limits: { maxActiveSegments: 2 } });
  const a = await cache.read(0, 0n),
    b = await cache.read(0, 1n);
  expect(await cache.read(0, 0n)).toBe(a);
  await cache.read(0, 2n);
  expect(() => cache.repack(b, "bitmap")).toThrowError(error("STALE_CHECKPOINT"));
  expect(await cache.read(0, 0n)).toBe(a);
  expect(cache.stats().activeSegments).toBe(2);
});

it("skips a partition with any dirty segment and evicts a whole clean partition", async () => {
  const cache = new CoveragePartitions(countedWindow(900_000n), 3, { limits: { maxActivePartitions: 2, maxActiveSegments: 5 } });
  const a = cache.repack(await cache.read(0, 0n), "bitmap");
  const other = await cache.read(0, 1n);
  const b = await cache.read(1, 0n),
    c = await cache.read(1, 1n);
  await cache.read(2, 0n);
  for (const old of [b, c]) expect(() => cache.repack(old, "bitmap")).toThrowError(error("STALE_CHECKPOINT"));
  expect(await cache.read(0, 0n)).toBe(a);
  expect(await cache.read(0, 1n)).toBe(other);
  expect(cache.stats()).toEqual({ activePartitions: 2, activeSegments: 3, dirtySegments: 1 });
});

it("pins all dirty segments until the host acknowledges the exact generation", async () => {
  let mode = "failure";
  const store: SegmentStore = {
    load: () => null,
    commit: async (snapshot, expected) => {
      expect(expected).toBe(0n);
      expect(snapshot.generation).toBe(2n);
      if (mode === "failure") throw new Error("write failed");
      return mode as "conflict" | "committed";
    },
  };
  const cache = new CoveragePartitions(countedWindow(300000n), 2, { store, limits: { maxActiveSegments: 1, maxActivePartitions: 1 } });
  const first = cache.repack(await cache.read(0, 0n), "bitmap");
  const latest = cache.update(first, new PackedBitmap());
  for (mode of ["failure", "conflict", "bad-ack"]) {
    await expect(cache.commit(latest)).rejects.toThrow();
    for (const [id, index, field] of [
      [1, 0n, "maxActivePartitions"],
      [0, 1n, "maxActiveSegments"],
    ] as const)
      await expect(cache.read(id, index)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { field } });
    expect(await cache.read(0, 0n)).toBe(latest);
  }
  mode = "committed";
  await cache.commit(latest);
  expect(cache.stats().dirtySegments).toBe(0);
  await cache.read(1, 0n);
  expect(cache.stats().activeSegments).toBe(1);
});

it("reserves cache space during async load and releases it on failure", async () => {
  let fail!: (error: Error) => void;
  const cache = new CoveragePartitions(countedWindow(300000n), 1, {
    limits: { maxActiveSegments: 1 },
    store: {
      load: () =>
        new Promise<null>((_, reject) => {
          fail = reject;
        }),
      commit: () => "conflict",
    },
  });
  const loading = cache.read(0, 0n);
  await expect(cache.read(0, 0n)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(cache.read(0, 1n)).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  fail(new Error("offline"));
  await expect(loading).rejects.toThrow("offline");
  expect(cache.stats().activePartitions).toBe(0);
});

it("prevents concurrent edits and eviction until a pending durable commit completes", async () => {
  let finish!: (ack: "committed") => void;
  const cache = new CoveragePartitions(countedWindow(300000n), 1, {
    limits: { maxActiveSegments: 1 },
    store: {
      load: () => null,
      commit: () =>
        new Promise<"committed">((resolve) => {
          finish = resolve;
        }),
    },
  });
  const current = cache.repack(await cache.read(0, 0n), "bitmap");
  const pending = cache.commit(current);
  expect(() => cache.repack(current, "interval")).toThrowError(error("STALE_CHECKPOINT"));
  await expect(cache.commit(current)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(cache.read(0, 1n)).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  finish("committed");
  await pending;
  expect(cache.stats().dirtySegments).toBe(0);
  await cache.read(0, 1n);
});

it("uses the last durable generation across edits, reload and stale writers", async () => {
  let saved: SegmentSnapshot | null = null;
  const writes: bigint[] = [];
  const store: SegmentStore = {
    load: () => saved,
    commit(snapshot, expected) {
      writes.push(expected);
      if ((saved?.generation ?? 0n) !== expected) return "conflict";
      saved = snapshot;
      return "committed";
    },
  };
  const open = () => new CoveragePartitions(countedWindow(10n), 1, { store });
  const a = open(),
    b = open();
  const original = await a.read(0, 0n),
    stale = await b.read(0, 0n);
  expect(() => a.repack(stale, "bitmap")).toThrowError(error("STALE_CHECKPOINT"));
  const first = a.repack(original, "bitmap");
  await a.commit(first);
  await a.commit(first);
  const second = a.repack(first, "sparse");
  await a.commit(a.repack(second, "interval"));
  await expect(b.commit(b.repack(stale, "bitmap"))).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(writes).toEqual([0n, 1n, 0n]);
  expect((await open().read(0, 0n)).generation).toBe(3n);
  expect(b.stats().dirtySegments).toBe(1);
});
