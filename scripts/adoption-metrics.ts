import assert from "node:assert/strict";

export function percentiles(samples: readonly number[]) {
  assert(samples.length > 0 && samples.every((v) => Number.isFinite(v) && v >= 0), "Invalid measurement");
  const values = [...samples].sort((a, b) => a - b);
  const rank = (p: number) => values[Math.ceil((values.length * p) / 100) - 1];
  return { samples: values.length, p50: rank(50), p95: rank(95), p99: rank(99), max: values.at(-1)! };
}

export async function measure<T>(samples: number[], work: () => Promise<T> | T) {
  const start = performance.now();
  const result = await work();
  samples.push(performance.now() - start);
  return result;
}
