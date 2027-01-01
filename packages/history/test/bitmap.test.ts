import { expect, it } from "vitest";
import {
  bitmapCapacity,
  createCoverage,
  getCoverageSummary,
  getMissingBitmap,
  getMissingIntervals,
  isCoverageComplete,
  markDisputed,
  markRetrieved,
  PackedBitmap,
} from "../src/coverage.js";
import { resolveExpectedCoverage, validateManifest } from "../src/index.js";
import { accepted, error, range, row, scope } from "./coverage-fixture.js";

const boundaries = [0, 7, 8, 31, 32, 255, 256, 4095, 4096, 4097, 65535];

it("packs exactly 65,536 positions into 8,192 bytes, least significant bit first", () => {
  const bitmap = new PackedBitmap();
  expect(bitmapCapacity).toBe(65536);
  expect(bitmap.validPositions).toBe(65536);
  expect(bitmap.toBytes().length).toBe(8192);
  const expected = new Uint8Array(8192);
  expected[0] = 0x81;
  expected[1] = 0x01;
  expected[3] = 0x80;
  expected[4] = 0x01;
  expected[31] = 0x80;
  expected[32] = 0x01;
  expected[511] = 0x80;
  expected[512] = 0x03;
  expected[8191] = 0x80;
  for (const p of [...boundaries].reverse()) bitmap.add(p);
  expect(bitmap.toBytes()).toEqual(expected);
  const restored = PackedBitmap.fromBytes(expected);
  expect(restored.count()).toBe(boundaries.length);
  expect([...restored.iterate()]).toEqual(boundaries);
});

it.each(boundaries)("adds and removes local position %i idempotently", (p) => {
  const bitmap = new PackedBitmap();
  expect(bitmap.has(p)).toBe(false);
  bitmap.add(p);
  bitmap.add(p);
  expect(bitmap.has(p)).toBe(true);
  expect(bitmap.count()).toBe(1);
  expect([...bitmap.iterate()]).toEqual([p]);
  bitmap.remove(p);
  bitmap.remove(p);
  expect(bitmap.has(p)).toBe(false);
  expect(bitmap.count()).toBe(0);
  expect([...bitmap.iterate()]).toEqual([]);
});

it("updates the full segment and handles both empty endpoints", () => {
  const bitmap = new PackedBitmap();
  bitmap.addRange(0, 65536);
  bitmap.addRange(0, 65536);
  bitmap.removeRange(0, 0);
  bitmap.removeRange(65536, 65536);
  expect(bitmap.count()).toBe(65536);
  expect(bitmap.toBytes().every((b) => b === 255)).toBe(true);
  bitmap.removeRange(1, 65535);
  expect([...bitmap.iterate()]).toEqual([0, 65535]);
  bitmap.removeRange(0, 65536);
  expect(bitmap.count()).toBe(0);
  expect(bitmap.toBytes().every((b) => b === 0)).toBe(true);
});

it("takes an independent iteration snapshot on first read", () => {
  const bitmap = new PackedBitmap(19);
  bitmap.add(2);
  const scan = bitmap.iterate();
  bitmap.add(18);
  expect(scan.next().value).toBe(2);
  bitmap.remove(18);
  bitmap.add(5);
  expect([...scan]).toEqual([18]);
  expect([...bitmap.iterate()]).toEqual([2, 5]);
});

it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 15, 16, 17, 65535])("packs a partial segment of %i positions and preserves zero padding", (n) => {
  const full = new PackedBitmap(n);
  full.addRange(0, n);
  const bytes = full.toBytes();
  expect(bytes.length).toBe(Math.ceil(n / 8));
  if (n) expect(bytes.at(-1)).toBe(2 ** (n % 8 || 8) - 1);
  const partial = PackedBitmap.fromBytes(bytes, n);
  expect(partial.count()).toBe(n);
  if (n) partial.remove(n - 1);
  expect(full.union(partial).toBytes()).toEqual(bytes);
  expect(full.intersection(partial).toBytes()).toEqual(partial.toBytes());
  const tail = full.difference(partial);
  expect([...tail.iterate()]).toEqual(n ? [n - 1] : []);
  expect(PackedBitmap.fromBytes(tail.toBytes(), n).count()).toBe(n ? 1 : 0);
  expect(() => partial.add(n)).toThrowError(error("INVALID_RECORD"));
  expect(() => partial.removeRange(0, n + 1)).toThrowError(error("INVALID_RECORD"));
});

it("rejects every unused final bit even when the byte length is exact", () => {
  for (let valid = 1; valid < 8; valid++) {
    for (let bit = valid; bit < 8; bit++) {
      expect(() => PackedBitmap.fromBytes(Uint8Array.of(255, 1 << bit), 8 + valid)).toThrowError(error("INVALID_RECORD"));
    }
  }
});

it("copies only the supplied view and never aliases input or exported bytes", () => {
  const source = Buffer.from([255, 0x81, 0x01, 255]);
  const bitmap = PackedBitmap.fromBytes(source.subarray(1, 3), 9);
  source.fill(0);
  bitmap.toBytes().fill(0);
  expect([...bitmap.iterate()]).toEqual([0, 7, 8]);
  expect(bitmap.count()).toBe(3);
});

it("rejects short, oversized, wrong-type, detached and spoofed byte views", () => {
  const detached = new Uint8Array(2);
  structuredClone(detached, { transfer: [detached.buffer] });
  const spoof = Object.defineProperty(new Uint8Array(2), "length", {
    get() {
      throw new Error("getter called");
    },
  });
  for (const input of [new Uint8Array(1), new Uint8Array(3), new Uint16Array(2), [0, 0], null, detached, spoof])
    expect(() => PackedBitmap.fromBytes(input as Uint8Array, 9)).toThrowError(error("INVALID_RECORD"));
  expect(() => PackedBitmap.fromBytes(new Uint8Array(8193))).toThrowError(error("INVALID_RECORD"));
});

it.each([-1, 0.5, NaN, Infinity, 65537, 2 ** 32, 1n, "1", null])("rejects invalid logical lengths %#", (value) => {
  expect(() => new PackedBitmap(value as number)).toThrowError(error("INVALID_RECORD"));
  expect(() => PackedBitmap.fromBytes(new Uint8Array(), value as number)).toThrowError(error("INVALID_RECORD"));
});

it.each([-1, 0.5, NaN, Infinity, 65536, 65537, 2 ** 32, 1n, "1", null])("rejects invalid offsets before bitwise coercion %#", (value) => {
  const bitmap = new PackedBitmap();
  bitmap.add(0);
  for (const method of ["has", "add", "remove"] as const) expect(() => bitmap[method](value as number)).toThrowError(error("INVALID_RECORD"));
  expect([...bitmap.iterate()]).toEqual([0]);
});

it.each([
  [-1, 5],
  [1, 0],
  [0, 65537],
  [65536, 65537],
  [3.5, 7],
  [0, NaN],
  [0, Infinity],
  [0, 1n as unknown as number],
])("fails invalid ranges atomically %#", (start, stop) => {
  const bitmap = new PackedBitmap();
  bitmap.add(3);
  for (const method of ["addRange", "removeRange"] as const) expect(() => bitmap[method](start, stop)).toThrowError(error("INVALID_RECORD"));
  expect([...bitmap.iterate()]).toEqual([3]);
  expect(bitmap.count()).toBe(1);
});

it.each(["union", "intersection", "difference"] as const)("requires equal logical lengths for %s even when byte lengths match", (method) => {
  const a = new PackedBitmap(9);
  a.add(8);
  for (const other of [new PackedBitmap(10), new PackedBitmap(17), Object.create(PackedBitmap.prototype), null])
    expect(() => a[method](other)).toThrowError(error("INVALID_RECORD"));
  expect([...a.iterate()]).toEqual([8]);
});

function check(bitmap: PackedBitmap, model: Set<number>) {
  expect(bitmap.count()).toBe(model.size);
  expect([...bitmap.iterate()]).toEqual([...model].sort((a, b) => a - b));
  const bytes = new Uint8Array(Math.ceil(bitmap.validPositions / 8));
  for (const p of model) {
    const i = Math.floor(p / 8);
    bytes[i] = bytes[i]! + 2 ** (p % 8);
  }
  expect(bitmap.toBytes()).toEqual(bytes);
}

it.each([1, 7, 8, 9, 31, 32, 33, 257])("matches independent Sets across mixed operations for %i positions", (n) => {
  let seed = n;
  function next(max: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * max);
  }
  const a = new PackedBitmap(n),
    b = new PackedBitmap(n);
  const left = new Set<number>(),
    right = new Set<number>();
  for (let i = 0; i < 256; i++) {
    const [target, model] = next(2) ? ([a, left] as const) : ([b, right] as const);
    const start = next(n);
    const single = next(2) === 0;
    const end = single ? start + 1 : start + next(n + 1 - start);
    const add = next(2) === 0;
    if (single) target[add ? "add" : "remove"](start);
    else target[add ? "addRange" : "removeRange"](start, end);
    for (let p = start; p < end; p++) {
      if (add) model.add(p);
      else model.delete(p);
    }
    check(target, model);
    expect(target.has(start)).toBe(model.has(start));
    if (i % 8 === 0) {
      check(a.union(b), new Set([...left, ...right]));
      check(a.intersection(b), new Set([...left].filter((p) => right.has(p))));
      check(a.difference(b), new Set([...left].filter((p) => !right.has(p))));
      check(b.difference(a), new Set([...right].filter((p) => !left.has(p))));
    }
  }
  a.union(a).removeRange(0, n);
  b.intersection(b).addRange(0, n);
  check(a, left);
  check(b, right);
  check(a.difference(a), new Set());
});

it.each([0n, 2n ** 38n])("updates adjacent segments at offsets 65,535 through 65,537 above segment %s", async (base) => {
  const prefix = base * 65536n + 65535n;
  const records = [row(0), row(1), row(2)];
  const manifest = validateManifest({
    schemaVersion: 1,
    manifestRef: "split",
    scope: { ...scope, startSlot: 9n },
    expectedRecords: prefix + 3n,
    ranges: [range(9, "missing", prefix), range(10, "available", 3n, records)],
  });
  const tracker = createCoverage(resolveExpectedCoverage(manifest, () => true));
  const before = getMissingBitmap(tracker, base);
  expect(before.count()).toBe(65536);
  expect(getMissingBitmap(tracker, base + 1n).validPositions).toBe(2);
  const middle = await markRetrieved(tracker, records[1]!);
  expect(middle.position).toBe(prefix + 1n);
  markDisputed(tracker, middle);
  expect([...getMissingBitmap(tracker, base + 1n).iterate()]).toEqual([1]);
  expect(getMissingBitmap(tracker, base).has(65535)).toBe(true);
  await markRetrieved(tracker, records[0]!);
  await markRetrieved(tracker, records[2]!);
  expect(getMissingBitmap(tracker, base).has(65535)).toBe(false);
  expect(before.has(65535)).toBe(true);
  expect(getMissingBitmap(tracker, base + 1n).count()).toBe(0);
  expect(getMissingIntervals(tracker).count()).toBe(prefix);
  expect(getCoverageSummary(tracker).missingRecords).toBe(prefix);
  expect(isCoverageComplete(tracker)).toBe(false);
  expect(() => getMissingBitmap(tracker, base + 2n)).toThrowError(error("INVALID_RECORD"));
});

it("keeps a detached bitmap independent of the tracker and interval snapshots", async () => {
  const records = Array.from({ length: 19 }, (_, i) => row(i));
  const tracker = createCoverage(accepted(records));
  for (const i of [18, 7, 0, 7, 9]) await markRetrieved(tracker, records[i]!);
  const bits = getMissingBitmap(tracker, 0n);
  const gaps = getMissingIntervals(tracker);
  expect(bits.validPositions).toBe(19);
  for (let i = 0; i < 19; i++) expect(bits.has(i)).toBe(gaps.contains(BigInt(i)));
  bits.removeRange(0, 19);
  expect(getMissingBitmap(tracker, 0n).count()).toBe(15);
  expect(getCoverageSummary(tracker).missingRecords).toBe(15n);
  for (const index of [-1n, 1n, 1n << 64n, 0 as unknown as bigint]) expect(() => getMissingBitmap(tracker, index)).toThrowError(error("INVALID_RECORD"));
});

it("refuses to invent a segment for empty or unresolved windows", () => {
  for (const unknown of [true, false]) {
    const ranges = unknown ? [{ startSlot: 10n, endSlotExclusive: 11n, status: "unknown" }] : [range(10, "verified-empty", 0n)];
    const manifest = validateManifest({ schemaVersion: 1, manifestRef: "none", scope, expectedRecords: unknown ? null : 0n, ranges });
    const tracker = createCoverage(resolveExpectedCoverage(manifest, () => true));
    expect(() => getMissingBitmap(tracker, 0n)).toThrowError(error(unknown ? "MISSING_EVIDENCE" : "INVALID_RECORD"));
  }
});
