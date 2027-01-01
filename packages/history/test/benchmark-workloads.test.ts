import { expect, it } from "vitest";
import { coverageMatrix, missingPositions, patterns, workload } from "../bench/workloads.mjs";

const base = { positions: 1_000_000, partitions: 1, percent: 25, pattern: "scattered", seed: 0 };

it("enumerates the 840 unique cases in a stable order without generating any datasets", () => {
  const cases = [...coverageMatrix(7)];
  expect(new Set(cases.map((item) => JSON.stringify(item))).size).toBe(840);
  expect(cases).toHaveLength(840);
  expect(cases[0]).toEqual({ ...base, percent: 1, seed: 7 });
  expect(cases.at(-1)).toEqual({ positions: 300_000_000, partitions: 10000, pattern: "fragmented", percent: 90, seed: 7 });
  expect(Object.isFrozen(cases[0])).toBe(true);
});

it.each(patterns)("produces ordered, distinct gaps of exact cardinality for %s", (pattern) => {
  let previous = -1,
    count = 0,
    adjacent = 0;
  for (const position of missingPositions({ ...base, pattern })) {
    if (position <= previous || position >= base.positions) throw new Error("Invalid position");
    if (count && position === previous + 1) adjacent++;
    previous = position;
    count++;
  }
  expect(count).toBe(250000);
  if (pattern === "continuous") expect(adjacent).toBe(count - 1);
  if (pattern === "fragmented") expect(adjacent).toBe(0);
  if (pattern === "mixed") expect(adjacent).toBeGreaterThanOrEqual(count / 2 - 1);
  if (pattern === "scattered") expect(adjacent).toBeLessThan(count / 2);
});

it("keeps a fixed seed independent of partition layout and streams only requested positions", () => {
  function first(input: typeof base) {
    const iterator = missingPositions(input);
    return Array.from({ length: 10 }, () => iterator.next().value);
  }
  const golden = [0, 14, 23, 24, 29, 31, 37, 40, 41, 44];
  expect(first(base)).toEqual(golden);
  expect(first({ ...base, partitions: 10000 })).toEqual(golden);
  expect(first({ ...base, seed: 1 })).not.toEqual(golden);
  expect(first({ ...base, positions: 300_000_000, pattern: "fragmented", percent: 50 })).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19]);
});

it("handles empty and full missing sets", () => {
  for (const pattern of patterns) {
    expect(missingPositions({ ...base, percent: 0, pattern }).next().done).toBe(true);
    const full = missingPositions({ ...base, percent: 100, pattern });
    expect([full.next().value, full.next().value]).toEqual([0, 1]);
  }
});

it.each([
  { partitions: 0 },
  { positions: 1e9 },
  { pattern: "random" },
  { percent: 51 },
  { seed: -1 },
  { seed: 2 ** 32 },
  { seed: 1.2 },
  { seed: "0" },
  { unknown: true },
])("rejects unsupported scenarios %o", (override) => {
  expect(() => workload({ ...base, ...override })).toThrow();
});
