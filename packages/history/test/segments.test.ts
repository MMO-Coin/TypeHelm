import { expect, it } from "vitest";
import { CoveragePartitions, PackedBitmap, type SegmentSnapshot, type SegmentStore } from "../src/coverage.js";
import { countedWindow, error } from "./coverage-fixture.js";

it("reserves a full unknown-to-the-reader segment with one interval", async () => {
  const cache = new CoveragePartitions(countedWindow(300_000_000n), 1);
  const current = await cache.read(0, 4576n);
  expect(Object.isFrozen(current)).toBe(true);
  expect(current.snapshot()).toEqual({
    manifestRef: "fixture",
    partitionCount: 1,
    partitionId: 0,
    segmentIndex: 4576n,
    startPosition: 4576n * 65536n,
    validPositions: 65536,
    cardinality: 65536,
    generation: 0n,
    representation: "interval",
    data: [["0", "65536"]],
  });
  expect(cache.stats()).toEqual({ activePartitions: 1, activeSegments: 1, dirtySegments: 0 });
});

it("publishes only changed generations and keeps each previous view immutable", async () => {
  const cache = new CoveragePartitions(countedWindow(12n), 1);
  const original = await cache.read(0, 0n);
  const bits = original.toBitmap();
  expect(cache.update(original, bits, "interval")).toBe(original);
  bits.removeRange(1, 11);
  const next = cache.update(original, bits, "sparse");
  bits.remove(11);
  expect(next.snapshot()).toMatchObject({ generation: 1n, cardinality: 2, representation: "sparse", data: Uint16Array.of(0, 11) });
  expect(original.has(5)).toBe(true);
  expect(next.has(5)).toBe(false);
  expect(cache.repack(next, "sparse")).toBe(next);
  expect(() => cache.update(original, bits)).toThrowError(error("STALE_CHECKPOINT"));
  expect(() => cache.update({ ...next }, bits)).toThrowError(error("STALE_CHECKPOINT"));
  const changed = cache.update(next, bits, "sparse");
  expect(changed.generation).toBe(2n);
  expect(changed.has(11)).toBe(false);
  await expect(cache.commit(next)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(cache.commit(changed)).rejects.toThrowError(error("INVALID_CHECKPOINT_STORE"));
  expect(cache.stats().dirtySegments).toBe(1);
});

it("keeps an empty segment payload-free even when callers request another packing", async () => {
  const cache = new CoveragePartitions(countedWindow(9n), 1);
  const empty = cache.update(await cache.read(0, 0n), new PackedBitmap(9), "sparse");
  expect(empty.snapshot()).toMatchObject({ representation: "empty", cardinality: 0, data: null });
  expect([...empty.iterate()]).toEqual([]);
  expect(empty.has(8)).toBe(false);
  expect(cache.repack(empty, "bitmap")).toBe(empty);
  const next = empty.toBitmap();
  next.add(8);
  expect(cache.update(empty, next).cardinality).toBe(1);
});

it("rejects invalid replacements and fragmented conversions atomically", async () => {
  const cache = new CoveragePartitions(countedWindow(12n), 1, { limits: { maxIntervals: 1 } });
  const current = await cache.read(0, 0n);
  const bits = current.toBitmap();
  bits.remove(2);
  expect(() => cache.update(current, bits, "interval")).toThrowError(error("LIMIT_EXCEEDED"));
  expect(() => cache.update(current, bits, "empty")).toThrowError(error("INVALID_RECORD"));
  expect(() => cache.update(current, bits, "not-supported" as never)).toThrowError(error("INVALID_RECORD"));
  expect(() => cache.update(current, new PackedBitmap(13))).toThrowError(error("INVALID_RECORD"));
  expect(await cache.read(0, 0n)).toBe(current);
  expect(cache.stats().dirtySegments).toBe(0);
  const sparse = cache.update(current, bits, "sparse");
  expect(() => cache.repack(sparse, "interval")).toThrowError(error("LIMIT_EXCEEDED"));
  expect(await cache.read(0, 0n)).toBe(sparse);
});

it("guards an update from reentrant writes through the input bitmap", async () => {
  const cache = new CoveragePartitions(countedWindow(12n), 1);
  const current = await cache.read(0, 0n);
  const bits = current.toBitmap();
  bits.toBytes = () => {
    cache.update(current, new PackedBitmap(12));
    return new Uint8Array(2);
  };
  expect(() => cache.update(current, bits)).toThrowError(error("STALE_CHECKPOINT"));
  expect(await cache.read(0, 0n)).toBe(current);
});

it.each(["interval", "sparse", "bitmap", "empty"] as const)("restores %s after durable acknowledgement and eviction", async (representation) => {
  let saved: SegmentSnapshot | null = null;
  const store: SegmentStore = {
    load: (address) => (address.partitionId === 0 ? saved : null),
    commit(snapshot, expected) {
      expect(expected).toBe(0n);
      saved = structuredClone(snapshot);
      return "committed";
    },
  };
  const cache = new CoveragePartitions(countedWindow(32n), 2, { limits: { maxActivePartitions: 1 }, store });
  const first = await cache.read(0, 0n);
  const bits = first.toBitmap();
  bits.removeRange(1, 12);
  if (representation === "empty") bits.removeRange(0, 16);
  const changed = cache.update(first, bits, representation);
  await cache.commit(changed);
  await cache.read(1, 0n);
  const restored = await cache.read(0, 0n);
  expect(restored === changed).toBe(false);
  expect(restored.snapshot()).toEqual(changed.snapshot());
  expect([...restored.iterate()]).toEqual([...bits.iterate()]);
  expect(() => cache.repack(changed, "interval")).toThrowError(error("STALE_CHECKPOINT"));
  for (const output of [store.load(changed) as SegmentSnapshot, restored.snapshot()]) {
    if (output.representation === "interval") output.data.length = 0;
    else output.data?.fill(0);
  }
  expect(restored.snapshot()).toEqual(changed.snapshot());
});

it.each([
  { manifestRef: "wrong" },
  { partitionId: 1 },
  { partitionCount: 2 },
  { segmentIndex: 1n },
  { startPosition: 1n },
  { validPositions: 8 },
  { generation: 0n },
  { generation: 1n << 64n },
  { cardinality: 2 },
  { representation: "other" },
  { representation: "empty", data: [], cardinality: 0 },
  { representation: "sparse", data: Uint16Array.of(1, 1), cardinality: 2 },
  { representation: "sparse", data: Uint16Array.of(8, 1), cardinality: 2 },
  { representation: "sparse", data: Uint16Array.of(9) },
  { representation: "sparse", data: new Uint16Array(10) },
  { representation: "sparse", data: Uint8Array.of(0) },
  { representation: "sparse", data: new Uint16Array(), cardinality: 0 },
  { representation: "interval", data: [["9", "10"]] },
  {
    representation: "interval",
    data: [
      ["0", "2"],
      ["1", "3"],
    ],
  },
  { representation: "bitmap", data: Uint8Array.of(1, 128) },
  { representation: "bitmap", data: Uint8Array.of(1) },
])("rejects malformed or misbound stored segment %# without caching it", async (patch) => {
  const cache = new CoveragePartitions(countedWindow(9n), 1, {
    store: {
      load: (address) => ({ ...address, generation: 1n, cardinality: 1, representation: "bitmap", data: Uint8Array.of(1, 0), ...patch }) as SegmentSnapshot,
      commit: () => "conflict",
    },
  });
  await expect(cache.read(0, 0n)).rejects.toMatchObject({ name: "HistoryError" });
  expect(cache.stats()).toEqual({ activePartitions: 0, activeSegments: 0, dirtySegments: 0 });
});
