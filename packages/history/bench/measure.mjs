import assert from "node:assert/strict";
import { getHeapStatistics } from "node:v8";

export function integer(value, max) {
  assert.match(value, /^[1-9][0-9]*$/);
  const n = Number(value);
  assert(n <= max, "Benchmark argument exceeds maximum " + max);
  return n;
}

// maxRSS covers the whole process. Heap and buffer figures are samples.
export function meter(mode) {
  const budgetMiB = integer(process.env.HISTORY_RSS_MIB ?? "256", 2048);
  const start = performance.now();
  const cpu = process.cpuUsage();
  let peakHeapBytes = 0,
    peakArrayBufferBytes = 0,
    peakRssBytes = 0;
  function sample() {
    const m = process.memoryUsage();
    peakHeapBytes = Math.max(peakHeapBytes, m.heapUsed);
    peakArrayBufferBytes = Math.max(peakArrayBufferBytes, m.arrayBuffers);
    peakRssBytes = Math.max(peakRssBytes, m.rss, process.resourceUsage().maxRSS * 1024);
    assert(peakRssBytes <= budgetMiB * 1048576, "Peak RSS " + peakRssBytes + " bytes exceeded " + budgetMiB + " MiB");
  }
  sample();
  return {
    sample,
    finish(metrics) {
      sample();
      const elapsedMs = performance.now() - start;
      const { user, system } = process.cpuUsage(cpu);
      console.log(
        JSON.stringify({
          mode,
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          budgetMiB,
          heapLimitBytes: getHeapStatistics().heap_size_limit,
          peakRssBytes,
          peakHeapBytes,
          peakArrayBufferBytes,
          startupMs: Math.round(start),
          elapsedMs: Math.round(elapsedMs),
          cpuMs: Math.round((user + system) / 1000),
          ...metrics,
        }),
      );
    },
  };
}

export function hash(n) {
  let digits = "";
  const zeroes = 32 - Math.ceil((32 - Math.clz32(n)) / 8);
  for (; n; n = Math.floor(n / 58)) digits = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[n % 58] + digits;
  return "1".repeat(zeroes) + digits;
}

export const scope = {
  genesisHash: hash(1),
  programId: hash(2),
  commitment: "finalized",
  startSlot: 1n,
  endSlotExclusive: 1n << 64n,
  filterVersion: 1,
  orderingVersion: 1,
};
