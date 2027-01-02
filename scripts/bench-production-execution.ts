import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { benchmarkExecution } from "./bench-execution.ts";
import { benchmarkStorage } from "./bench-execution-storage.ts";
import { benchmarkConcurrency } from "./bench-execution-concurrency.ts";
import { checkProductionBaseline } from "./check-production-baseline.ts";

await checkProductionBaseline();
const capacity = await benchmarkExecution();
assert.deepEqual(capacity.packets, { cases: 6996, fits: 3461 });
const storage = await benchmarkStorage();
const concurrency = await benchmarkConcurrency();
const dir = mkdtempSync(join(tmpdir(), "typehelm-application-"));
try {
  const result = join(dir, "application.json");
  execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "test/cli/production-benchmarks.test.ts"], {
    env: { ...process.env, TYPEHELM_BENCH_OUTPUT: result },
    stdio: ["ignore", "ignore", "inherit"],
    timeout: 180000,
  });
  const application = JSON.parse(readFileSync(result, "utf8"));
  console.log(JSON.stringify({ capacity, storage, concurrency, application }, null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
