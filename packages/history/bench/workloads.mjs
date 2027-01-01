import { HistoryError } from "../dist/errors.js";
import { reconstructionFields } from "../dist/reconstructionTypes.js";

export const sizes = Object.freeze([1, 5, 10, 50, 100, 300].map((n) => n * 1_000_000));
export const partitionCounts = Object.freeze([1, 10, 100, 1000, 10000]);
export const patterns = Object.freeze(["scattered", "continuous", "mixed", "fragmented"]);
export const percentages = Object.freeze([1, 5, 10, 25, 50, 75, 90]);
export const defaultSeed = 0x51e77;

export function workload(input) {
  const {
    positions,
    partitions,
    pattern,
    percent,
    seed = defaultSeed,
  } = reconstructionFields(input, ["positions", "partitions", "pattern", "percent", "seed"], "workload");
  function check(field, valid) {
    if (!valid) throw new HistoryError("INVALID_LIMIT", "Unsupported workload " + field, { field });
  }
  check("positions", sizes.includes(positions));
  check("partitions", partitionCounts.includes(partitions));
  check("pattern", patterns.includes(pattern));
  check("percent", percent === 0 || percent === 100 || percentages.includes(percent));
  check("seed", Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff);
  return Object.freeze({ positions, partitions, pattern, percent, seed });
}

export function* coverageMatrix(seed = defaultSeed) {
  for (const positions of sizes)
    for (const partitions of partitionCounts)
      for (const pattern of patterns) for (const percent of percentages) yield workload({ positions, partitions, pattern, percent, seed });
}

// Sample without replacement in position order. Partition layout never changes the gaps.
// One PRNG word and counters suffice even for a 300M-position workload.
export function* missingPositions(input) {
  const { positions, pattern, percent, seed } = workload(input);
  const target = (positions * percent) / 100;
  if (pattern === "fragmented") {
    let remainder = 0;
    for (let i = 0; i < positions; i++) {
      remainder += percent;
      if (remainder >= 100) {
        remainder -= 100;
        yield i;
      }
    }
    return;
  }
  const prefix = pattern === "continuous" ? target : pattern === "mixed" ? target / 2 : 0;
  for (let i = 0; i < prefix; i++) yield i;
  let state = seed,
    needed = target - prefix;
  for (let i = prefix; needed > 0 && i < positions; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    if ((state / 2 ** 32) * (positions - i) < needed) {
      needed--;
      yield i;
    }
  }
}
