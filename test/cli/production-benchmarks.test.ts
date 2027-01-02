import { expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compareCU, controlledReport } from "../../scripts/bench-execution-controlled.ts";
import { latency } from "../../scripts/bench-recovery.ts";
import { benchmarkStorage } from "../../scripts/bench-execution-storage.ts";
import { transactionExample } from "../transaction-execution.js";
import { openSqliteOperationStore } from "../../src/execution/sqlite.js";
import { createTransactionCoordinator } from "../../src/execution/transaction-coordinator.js";

it("reviews regressions above five percent and rejects missing controlled pairs", () => {
  expect(compareCU(100, 105, 105).review).toBe(false);
  expect(compareCU(100, 106, 100).review).toBe(true);
  expect(compareCU(100, 90, 95).review).toBe(true);
  expect(() => compareCU(0, 1, 1)).toThrow();
  expect(() => controlledReport(["{}"], false)).toThrow();
});
it("measures recovery at every boundary with each driver", async () => {
  const { memory, sqlite, fakeIndexedDB } = await benchmarkStorage(1);
  for (const driver of [sqlite, fakeIndexedDB]) {
    expect(driver.boundaries).toEqual(memory.boundaries);
    expect(driver.readMs.samples).toBe(memory.readMs.samples);
    expect(driver.readMs.p99).toBeGreaterThanOrEqual(driver.readMs.p95);
  }
});
it("compares local execution latency with a memory baseline under the same application workload", async () => {
  const output = process.env.TYPEHELM_BENCH_OUTPUT;
  const dir = mkdtempSync(join(tmpdir(), "typehelm-app-"));
  const results = [];
  const initial = process.memoryUsage().rss;
  let peak = initial;
  try {
    const sqlite = await openSqliteOperationStore(join(dir, "app.db"), { create: true });
    try {
      for (const version of [0, 1] as const) {
        const times = { memory: [] as number[], sqlite: [] as number[] };
        for (let i = 0; i < (output ? 100 : 2); i++) {
          for (const driver of (i % 2 ? ["sqlite", "memory"] : ["memory", "sqlite"]) as ("sqlite" | "memory")[]) {
            const { options, methods, approve, verifyEffects } = await transactionExample(version);
            const store = driver === "sqlite" ? sqlite : options.store;
            const start = performance.now();
            const c = await createTransactionCoordinator({ ...options, store, operation: { ...options.operation, nonce: BigInt(2 * i + version) } });
            const result = await c.execute(approve);
            times[driver].push(performance.now() - start);
            expect(result).toBe("completed");
            expect(methods.sendTransaction).toHaveBeenCalledOnce();
            expect(verifyEffects).toHaveBeenCalledOnce();
            options.store.close();
            peak = Math.max(peak, process.memoryUsage().rss);
          }
        }
        results.push({ version, memoryMs: latency(times.memory), sqliteMs: latency(times.sqlite) });
      }
    } finally {
      sqlite.close();
    }
    const growthLimit = 256 * 1024 * 1024;
    expect(peak - initial).toBeLessThan(growthLimit);
    if (output) writeFileSync(output, JSON.stringify({ results, initial, peak, growthLimit }), { flag: "wx" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 150000);
