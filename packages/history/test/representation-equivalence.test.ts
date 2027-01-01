import { expect, it } from "vitest";
import { deriveRecordPosition, encodeRecordIdentity } from "../src/index.js";
import { CoveragePartitions, PackedBitmap, createCoverage, getCoverageSummary, getMissingIntervals, markRetrieved } from "../src/coverage.js";
import { accepted, countedWindow, row } from "./coverage-fixture.js";

it.each([1, 8, 17, 255, 4097, 65536])("keeps local offsets and cardinality through every representation at size %i", async (size) => {
  const cache = new CoveragePartitions(countedWindow(BigInt(size)), 1);
  let current = await cache.read(0, 0n);
  const members = new Set([0, size - 1]);
  for (let i = 5; i < size; i += 31) members.add(i);
  const sorted = [...members].sort((a, b) => a - b);
  const bits = new PackedBitmap(size);
  for (const p of members) bits.add(p);
  current = cache.update(current, bits, "bitmap");
  for (const format of ["sparse", "interval", "bitmap", "interval", "sparse"] as const) {
    const previous = current;
    current = cache.repack(current, format);
    expect(current.representation).toBe(format);
    expect(current.generation).toBe(previous.generation + 1n);
    expect(current.cardinality).toBe(members.size);
    expect([...current.iterate()]).toEqual(sorted);
    expect(current.toBitmap().toBytes()).toEqual(bits.toBytes());
    for (let i = 0; i < size; i++) if (current.has(i) !== members.has(i)) throw new Error("incorrect offset " + i);
  }
  const empty = cache.update(current, new PackedBitmap(size));
  expect(empty.representation).toBe("empty");
  expect([...empty.iterate()]).toEqual([]);
  expect([...cache.update(empty, bits, "interval").iterate()]).toEqual(sorted);
});

it("coalesces adjacent runs and sorts sparse offsets independently of insertion order", async () => {
  const cache = new CoveragePartitions(countedWindow(65536n), 1);
  const bits = new PackedBitmap();
  for (const offset of [65535, 1, 3, 4, 2, 7, 0, 1]) bits.add(offset);
  const intervals = cache.update(await cache.read(0, 0n), bits, "interval");
  expect(intervals.snapshot().data).toEqual([
    ["0", "5"],
    ["7", "8"],
    ["65535", "65536"],
  ]);
  expect(cache.repack(intervals, "sparse").snapshot().data).toEqual(Uint16Array.of(0, 1, 2, 3, 4, 7, 65535));
});

it("preserves canonical identities and verification state across repartitioning and repacking", async () => {
  const records = Array.from({ length: 17 }, (_, i) => row(i));
  const expected = accepted(records);
  const tracker = createCoverage(expected);
  const original = records.map((r) => encodeRecordIdentity(r.identity));
  const claims = [];
  for (const i of [16, 9, 1, 0, 8, 9, 4]) claims.push(await markRetrieved(tracker, records[i]!));
  const gaps = getMissingIntervals(tracker);
  const summary = getCoverageSummary(tracker);
  for (const count of [1, 3, 17, 10000]) {
    const cache = new CoveragePartitions(expected, count, { limits: { maxActivePartitions: 17 } });
    for (const claim of claims) {
      const { partitionId, segmentIndex, offset } = cache.locate(claim);
      const current = await cache.read(partitionId, segmentIndex);
      const missing = current.toBitmap();
      missing.remove(offset);
      cache.update(current, missing, "sparse");
    }
    for (const [i, record] of records.entries()) {
      const position = deriveRecordPosition(expected, record.identity);
      const { partitionId, segmentIndex, offset } = cache.locate(position);
      const current = cache.repack(await cache.read(partitionId, segmentIndex), "bitmap");
      expect(current.startPosition + BigInt(offset)).toBe(position.position);
      expect(current.has(offset)).toBe(gaps.contains(position.position));
      expect(encodeRecordIdentity(record.identity)).toEqual(original[i]);
    }
  }
  expect(getCoverageSummary(tracker)).toEqual(summary);
});
