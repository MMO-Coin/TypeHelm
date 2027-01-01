import { expect, it } from "vitest";
import { createCoverage, getCoverageSummary, getMissingIntervals, isCoverageComplete, markDisputed, markRetrieved, MissingIntervals } from "../src/coverage.js";
import { resolveExpectedCoverage, validateManifest } from "../src/index.js";
import { accepted, error, range, row, scope } from "./coverage-fixture.js";

const end = 1n << 64n;

function spans(...pairs: [bigint, bigint][]) {
  const set = new MissingIntervals();
  for (const [start, stop] of pairs) set.addRange(start, stop);
  return set;
}
const pairs = (set: MissingIntervals) => [...set.iterate()].flat().map(({ start, endExclusive }) => [start, endExclusive]);

it("merges adjacent missing runs, splits on partial recovery and clears the backlog", () => {
  const gaps = spans([100n, 200n]);
  expect(gaps.count()).toBe(100n);
  expect([99n, 100n, 199n, 200n].map((p) => gaps.contains(p))).toEqual([false, true, true, false]);
  gaps.addRange(200n, 300n);
  expect(pairs(gaps)).toEqual([[100n, 300n]]);
  gaps.removeRange(150n, 250n);
  expect(pairs(gaps)).toEqual([
    [100n, 150n],
    [250n, 300n],
  ]);
  expect(gaps.count()).toBe(100n);
  gaps.removeRange(100n, 300n);
  expect(gaps.size).toBe(0);
  expect(gaps.count()).toBe(0n);
  expect([...gaps.iterate()]).toEqual([]);
});

it("normalizes reverse order, nested, overlapping, duplicate and bridging inserts", () => {
  const set = spans([90n, 100n], [50n, 70n], [20n, 30n], [10n, 20n], [40n, 60n], [55n, 56n], [70n, 90n], [29n, 41n], [10n, 100n]);
  expect(pairs(set)).toEqual([[10n, 100n]]);
  expect(set.count()).toBe(90n);
});

it("trims both edges and removes several whole runs, ignoring repeated recoveries", () => {
  const set = spans([1n, 10n], [20n, 30n], [40n, 50n], [60n, 70n]);
  for (let i = 0; i < 2; i++) {
    set.removeRange(5n, 65n);
    set.removeRange(0n, 3n);
    set.removeRange(68n, 99n);
  }
  expect(pairs(set)).toEqual([
    [3n, 5n],
    [65n, 68n],
  ]);
  expect(set.count()).toBe(5n);
});

it("leaves a set unchanged for empty updates and touching removals", () => {
  const set = spans([5n, 10n]);
  for (const p of [0n, 5n, 7n, 10n, end]) {
    set.addRange(p, p);
    set.removeRange(p, p);
  }
  set.removeRange(0n, 5n);
  set.removeRange(10n, end);
  expect(pairs(set)).toEqual([[5n, 10n]]);
});

it("keeps the full u64 domain exact without enumerating positions", () => {
  const set = spans([0n, end]);
  expect(set.count()).toBe(end);
  const top = end - 1n;
  set.removeRange(1n, top);
  expect(set.contains(top)).toBe(true);
  expect(set.count()).toBe(2n);
  expect(pairs(MissingIntervals.fromJSON(JSON.parse(JSON.stringify(set))))).toEqual([
    [0n, 1n],
    [top, end],
  ]);
  set.removeRange(top, end);
  expect(set.contains(top)).toBe(false);
});

it.each([-1n, end, end + 1n, 0 as unknown as bigint, null as unknown as bigint])("rejects invalid positions %#", (position) => {
  expect(() => new MissingIntervals().contains(position)).toThrowError(error("INVALID_RECORD"));
});

it.each([
  [-1n, 1n],
  [4n, 3n],
  [end, end + 1n],
  [0n, Number.MAX_SAFE_INTEGER as unknown as bigint],
  [0 as unknown as bigint, 1n],
])("rejects invalid bounds without mutation %#", (a, b) => {
  const set = spans([1n, 2n]);
  expect(() => set.addRange(a, b)).toThrowError(error("INVALID_RECORD"));
  expect(() => set.removeRange(a, b)).toThrowError(error("INVALID_RECORD"));
  expect(set.count()).toBe(1n);
});

it("uses the same long right-hand interval across several left-hand runs", () => {
  const a = spans([0n, 10n], [20n, 30n], [40n, 50n], [60n, 70n]);
  const b = spans([5n, 45n], [50n, 60n], [65n, 70n]);
  expect(pairs(a.intersection(b))).toEqual([
    [5n, 10n],
    [20n, 30n],
    [40n, 45n],
    [65n, 70n],
  ]);
  expect(pairs(a.difference(b))).toEqual([
    [0n, 5n],
    [45n, 50n],
    [60n, 65n],
  ]);
  expect(pairs(b.difference(a))).toEqual([
    [10n, 20n],
    [30n, 40n],
    [50n, 60n],
  ]);
  expect(a.difference(a).count()).toBe(0n);
  a.intersection(a).removeRange(0n, end);
  expect(a.count()).toBe(40n);
  expect(b.count()).toBe(55n);
});

it("handles fragmentation and bounded batches at the default interval limit", () => {
  const gaps = new MissingIntervals({ maxBatchRecords: 97 });
  for (let i = 0n; i < 131072n; i += 2n) gaps.addRange(i, i + 1n);
  expect(() => gaps.addRange(131072n, 131073n)).toThrowError(error("LIMIT_EXCEEDED"));
  let count = 0;
  for (const batch of gaps.iterate()) {
    expect(batch.length).toBeLessThanOrEqual(97);
    expect(batch[0]!.start).toBe(BigInt(count) * 2n);
    count += batch.length;
  }
  expect(count).toBe(65536);
  gaps.addRange(0n, 131072n);
  expect(gaps.size).toBe(1);
  expect(gaps.count()).toBe(131072n);
});

it("checks final fragmentation before committing a split or an insertion", () => {
  const set = new MissingIntervals({ maxIntervals: 1 });
  set.addRange(1n, 9n);
  expect(() => set.removeRange(4n, 7n)).toThrowError(error("LIMIT_EXCEEDED"));
  expect(() => set.addRange(11n, 12n)).toThrowError(error("LIMIT_EXCEEDED"));
  set.addRange(9n, 10n);
  expect(pairs(set)).toEqual([[1n, 10n]]);
  expect(set.count()).toBe(9n);
});

it("enforces the receiver's interval limit on set operations without changing either input", () => {
  const a = new MissingIntervals({ maxIntervals: 1 });
  a.addRange(0n, 10n);
  const b = spans([1n, 2n], [3n, 4n]);
  expect(() => a.intersection(b)).toThrowError(error("LIMIT_EXCEEDED"));
  expect(() => a.difference(b)).toThrowError(error("LIMIT_EXCEEDED"));
  expect(b.intersection(a).count()).toBe(2n);
  expect(a.count()).toBe(10n);
});

it("freezes batches and detects changes between reads while allowing no-op replays", () => {
  const set = spans([1n, 2n], [3n, 4n], [5n, 6n]);
  const scan = set.iterate(1);
  const first = scan.next().value;
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first[0])).toBe(true);
  set.addRange(1n, 2n);
  set.removeRange(4n, 5n);
  expect(scan.next().value[0].start).toBe(3n);
  set.removeRange(1n, 6n);
  expect(() => scan.next()).toThrowError(error("CONFLICTING_EVIDENCE"));
});

it.each([0, -1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("rejects invalid batch sizes %#", (size) => {
  expect(() => [...new MissingIntervals().iterate(size)]).toThrowError(error("INVALID_LIMIT"));
});
it("rejects batches above the host limit before reading even an empty set", () => {
  expect(() => new MissingIntervals({ maxBatchRecords: 1 }).iterate(2).next()).toThrowError(error("LIMIT_EXCEEDED"));
});

it.each(
  [
    null,
    {},
    "[]",
    [null],
    [[]],
    [["1"]],
    [["1", "2", "3"]],
    [[1, 2]],
    [[1n, 2n]],
    [["-1", "2"]],
    [["01", "2"]],
    [["0", "1e3"]],
    [["0", " 2"]],
    [["0", "2\n"]],
    [["0", "1".repeat(100)]],
    [["0", String(end + 1n)]],
    [["3", "3"]],
    [["3", "2"]],
    [
      ["1", "4"],
      ["3", "5"],
    ],
    [
      ["1", "4"],
      ["2", "3"],
    ],
    [
      ["1", "4"],
      ["1", "4"],
    ],
    [
      ["1", "4"],
      ["4", "8"],
    ],
    [
      ["8", "9"],
      ["1", "4"],
    ],
    new Array(1),
    [new Array(2)],
  ].map((value) => ({ value })),
)("rejects malformed or noncanonical serialized intervals %#", ({ value }) => {
  expect(() => MissingIntervals.fromJSON(value)).toThrowError(error("INVALID_RECORD"));
});

it("checks declared lengths before reads and never evaluates input getters", () => {
  const trap = {
    get() {
      throw new Error("getter invoked");
    },
  };
  const pair = Object.defineProperty(["0", "1"], 0, trap);
  const input = Object.defineProperty(new Array(2), 0, trap);
  expect(() => MissingIntervals.fromJSON(input, { maxIntervals: 1 })).toThrowError(error("LIMIT_EXCEEDED"));
  for (const value of [input, [pair]]) expect(() => MissingIntervals.fromJSON(value)).toThrowError(error("INVALID_RECORD"));
});

it("detaches both serialized output and restored input", () => {
  const input = [["10", "100"]];
  const set = MissingIntervals.fromJSON(input);
  input[0]![0] = "20";
  set.toJSON()[0]![1] = "30";
  expect(JSON.stringify(set)).toBe('[["10","100"]]');
});

it("snapshots outstanding retrievals independently of verification and disputes", async () => {
  const records = Array.from({ length: 6 }, (_, i) => row(i));
  const tracker = createCoverage(accepted(records, "missing"));
  const initial = getMissingIntervals(tracker);
  for (const i of [4, 0, 4, 2]) markDisputed(tracker, await markRetrieved(tracker, records[i]!));
  const current = getMissingIntervals(tracker);
  expect(pairs(initial)).toEqual([[0n, 6n]]);
  expect(pairs(current)).toEqual([
    [1n, 2n],
    [3n, 4n],
    [5n, 6n],
  ]);
  expect(current.count()).toBe(getCoverageSummary(tracker).missingRecords);
  current.removeRange(0n, 6n);
  expect(getMissingIntervals(tracker).count()).toBe(3n);
  for (const i of [5, 1, 3]) await markRetrieved(tracker, records[i]!);
  expect(getMissingIntervals(tracker).size).toBe(0);
  expect(isCoverageComplete(tracker)).toBe(false);
});

it("distinguishes unresolved, empty and large count-only manifest windows", () => {
  function snapshot(ranges: unknown[], expectedRecords: bigint | null) {
    const manifest = validateManifest({ schemaVersion: 1, manifestRef: "fixture", scope, expectedRecords, ranges });
    return getMissingIntervals(createCoverage(resolveExpectedCoverage(manifest, () => true)));
  }
  expect(() => snapshot([{ startSlot: 10n, endSlotExclusive: 11n, status: "unknown" }], null)).toThrowError(error("MISSING_EVIDENCE"));
  expect(snapshot([range(10, "verified-empty", 0n)], 0n).size).toBe(0);
  expect(pairs(snapshot([range(10, "missing", 300000000n)], 300000000n))).toEqual([[0n, 300000000n]]);
});
