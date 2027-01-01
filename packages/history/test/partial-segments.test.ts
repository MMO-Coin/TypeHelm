import { expect, it } from "vitest";
import { CoveragePartitions, PackedBitmap } from "../src/coverage.js";
import { at, countedWindow, error } from "./coverage-fixture.js";

it.each([1n, 7n, 8n, 9n, 65535n, 65536n, 65537n, 131072n, 300_000_000n, 2n ** 53n + 3n, (1n << 64n) - 1n])(
  "bounds the final segment of %s positions",
  async (total) => {
    const cache = new CoveragePartitions(countedWindow(total), 1);
    const index = (total - 1n) / 65536n;
    const size = Number(total - index * 65536n);
    const tail = await cache.read(0, index);
    expect(tail.startPosition).toBe(index * 65536n);
    expect(tail.validPositions).toBe(size);
    expect(tail.cardinality).toBe(size);
    expect(tail.has(size - 1)).toBe(true);
    expect(() => tail.has(size)).toThrowError(error("INVALID_RECORD"));
    expect(() => tail.has(-1)).toThrowError(error("INVALID_RECORD"));
    expect(cache.locate(at(total - 1n))).toEqual({ partitionId: 0, segmentIndex: index, offset: size - 1 });
    const packed = cache.repack(tail, "bitmap");
    const bytes = packed.toBitmap().toBytes();
    expect(bytes.length).toBe(Math.ceil(size / 8));
    expect(bytes.at(-1)).toBe(2 ** (size % 8 || 8) - 1);
    await expect(cache.read(0, index + 1n)).rejects.toThrowError(error("INVALID_RECORD"));
    await expect(cache.read(0, -1n)).rejects.toThrowError(error("INVALID_RECORD"));
  },
);

it("splits segments at each partition boundary without rounding global starts", async () => {
  const cache = new CoveragePartitions(countedWindow(196613n), 3);
  const starts = [0n, 65538n, 131076n];
  for (const [id, start] of starts.entries()) {
    const head = await cache.read(id, 0n);
    const tail = await cache.read(id, 1n);
    expect(head.startPosition).toBe(start);
    expect(head.validPositions).toBe(65536);
    expect(tail.startPosition).toBe(start + 65536n);
    expect(tail.validPositions).toBe(id === 2 ? 1 : 2);
    expect(cache.locate(at(start))).toEqual({ partitionId: id, segmentIndex: 0n, offset: 0 });
    expect(cache.locate(at(start + 65536n))).toEqual({ partitionId: id, segmentIndex: 1n, offset: 0 });
    expect(() => cache.update(tail, new PackedBitmap())).toThrowError(error("INVALID_RECORD"));
  }
});

it("round trips exact offsets near the u64 boundary across 10,000 partitions", async () => {
  const total = (1n << 64n) - 1n;
  const cache = new CoveragePartitions(countedWindow(total), 10000);
  for (const pos of [0n, 2n ** 53n + 1n, total - 65537n, total - 2n, total - 1n]) {
    const { partitionId, segmentIndex, offset } = cache.locate(at(pos));
    const segment = await cache.read(partitionId, segmentIndex);
    expect(segment.startPosition + BigInt(offset)).toBe(pos);
    expect(segment.has(offset)).toBe(true);
  }
});
