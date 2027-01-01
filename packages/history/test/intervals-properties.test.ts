import { expect, it } from "vitest";
import { MissingIntervals } from "../src/coverage.js";

// Build canonical runs independently from individual positions.
function reference(positions: Set<number>, offset: bigint) {
  const result: [string, string][] = [];
  for (const p of [...positions].sort((a, b) => a - b)) {
    if (positions.has(p - 1)) continue;
    let stop = p + 1;
    while (positions.has(stop)) stop++;
    result.push([String(offset + BigInt(p)), String(offset + BigInt(stop))]);
  }
  return result;
}

it("checks every pair of subsets of six positions against an independent set model", () => {
  const domain = [0, 1, 2, 3, 4, 5];
  const sets = Array.from({ length: 64 }, (_, mask) => {
    const values = new Set(domain.filter((p) => mask & (1 << p)));
    return { values, gaps: MissingIntervals.fromJSON(reference(values, 0n)) };
  });
  for (const a of sets)
    for (const b of sets) {
      const shared = new Set([...a.values].filter((p) => b.values.has(p)));
      const rest = new Set([...a.values].filter((p) => !b.values.has(p)));
      const intersection = a.gaps.intersection(b.gaps);
      const difference = a.gaps.difference(b.gaps);
      expect(intersection.toJSON()).toEqual(reference(shared, 0n));
      expect(difference.toJSON()).toEqual(reference(rest, 0n));
      expect(intersection.count() + difference.count()).toBe(a.gaps.count());
    }
  for (const { gaps, values } of sets) expect(gaps.toJSON()).toEqual(reference(values, 0n));
});

it.each([0n, 65504n, 2n ** 53n + 13n, (1n << 64n) - 64n])("matches a Set after each seeded update at offset %s", (offset) => {
  let seed = 0x12345678;
  function next(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  }
  const values = new Set<number>();
  let gaps = new MissingIntervals();
  for (let step = 0; step < 1000; step++) {
    const first = next(65);
    const stop = Math.min(64, first + next(step % 10 === 0 ? 65 : 7));
    const add = next(2) === 0;
    const start = offset + BigInt(first),
      end = offset + BigInt(stop);
    // Repeat every operation to exercise replay as part of the same sequence.
    for (let i = 0; i < 2; i++) {
      if (add) gaps.addRange(start, end);
      else gaps.removeRange(start, end);
    }
    for (let p = first; p < stop; p++) {
      if (add) values.add(p);
      else values.delete(p);
    }
    const runs = reference(values, offset);
    expect(gaps.count()).toBe(BigInt(values.size));
    expect(gaps.size).toBe(runs.length);
    expect(gaps.toJSON()).toEqual(runs);
    const members = Array.from({ length: 64 }, (_, i) => i).filter((i) => gaps.contains(offset + BigInt(i)));
    expect(members).toEqual([...values].sort((a, b) => a - b));
    if (step % 23 === 0) gaps = MissingIntervals.fromJSON(JSON.parse(JSON.stringify(gaps)));
  }
});

it("produces identical serialized output across insertion orders and batch sizes", () => {
  const ranges = Array.from({ length: 127 }, (_, i) => [BigInt(7 * i), BigInt(7 * i + 1 + (i % 9))] as const);
  const expected = new MissingIntervals();
  for (const [a, b] of ranges) expected.addRange(a, b);
  for (const stride of [2, 7, 31, 126]) {
    const gaps = new MissingIntervals();
    for (let i = 0; i < ranges.length; i++) gaps.addRange(...ranges[(i * stride) % ranges.length]!);
    expect(JSON.stringify(gaps)).toBe(JSON.stringify(expected));
    for (const batch of [1, 3, 17, 100]) expect([...gaps.iterate(batch)].flat()).toEqual([...expected.iterate()].flat());
  }
});
