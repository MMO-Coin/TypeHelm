import { availableParallelism, cpus, release, totalmem } from "node:os";
import { getHeapStatistics } from "node:v8";
import { HistoryError } from "../dist/errors.js";

// Process high-water RSS includes startup. Heap and ArrayBuffer peaks are sampled.
export function startMetrics(maxRssBytes) {
  if (!Number.isSafeInteger(maxRssBytes) || maxRssBytes <= 0) throw new HistoryError("INVALID_LIMIT", "Invalid RSS ceiling", { field: "maxRssBytes" });
  const environment = Object.freeze({
    node: process.version,
    v8: process.versions.v8,
    platform: process.platform,
    release: release(),
    arch: process.arch,
    cpu: cpus()[0]?.model ?? "unknown",
    parallelism: availableParallelism(),
    totalMemoryBytes: totalmem(),
    heapLimitBytes: getHeapStatistics().heap_size_limit,
  });
  const start = performance.now(),
    cpu = process.cpuUsage();
  let peakRssBytes = 0,
    sampledHeapBytes = 0,
    sampledArrayBufferBytes = 0;
  function sample() {
    const memory = process.memoryUsage();
    peakRssBytes = Math.max(peakRssBytes, memory.rss, process.resourceUsage().maxRSS * 1024);
    if (peakRssBytes > maxRssBytes)
      throw new HistoryError("LIMIT_EXCEEDED", "Peak RSS exceeded RAM profile", { field: "maxRssBytes", actual: peakRssBytes, allowed: maxRssBytes });
    sampledHeapBytes = Math.max(sampledHeapBytes, memory.heapUsed);
    sampledArrayBufferBytes = Math.max(sampledArrayBufferBytes, memory.arrayBuffers);
  }
  sample();
  return {
    environment,
    sample,
    finish() {
      sample();
      const { user, system } = process.cpuUsage(cpu);
      return Object.freeze({ elapsedMs: performance.now() - start, cpuMs: (user + system) / 1000, peakRssBytes, sampledHeapBytes, sampledArrayBufferBytes });
    },
  };
}
