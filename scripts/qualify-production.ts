/** Local source and installed archive checks. Never tags, publishes or sends live transactions. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const env = { ...process.env, NO_DNA: "1", CI_REQUIRE_ALL: "twins,programs" };
const node = (...args: string[]) => execFileSync(process.execPath, args, { cwd, env, stdio: "inherit" });
execFileSync("npm", ["run", "build"], { cwd, env, stdio: "inherit" });
for (const config of ["tsconfig.test.json", "examples/tsconfig.json", "test/browser/tsconfig.json"]) node("node_modules/typescript/bin/tsc", "-p", config);
node("scripts/llms.ts", "--check");
node("scripts/check-production-baseline.ts");
node(
  "node_modules/vitest/vitest.mjs",
  "run",
  "test/client",
  "test/cli/release-check.test.ts",
  "test/cli/production-benchmarks.test.ts",
  "test/cli/execution-benchmarks.test.ts",
  "test/cli/proof-benchmarks.test.ts",
  ...[
    "execution-",
    "production-sdk",
    "transaction-coordinator",
    "proof-",
    "keeper-",
    "mmo-",
    "wallet-execution",
    "protected-execution",
    "presigned-authorization",
    "authorization-approvals",
    "ownership-migration",
    "checkpoint-lifecycle",
  ].map((s) => "test/integrations/" + s),
  "--maxWorkers=2",
);
node("scripts/qualify-execution-recovery.ts");
node("scripts/bench-production-execution.ts");
const dir = mkdtempSync(join(tmpdir(), "typehelm-local-candidate-"));
try {
  const result = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", dir], { cwd, env, encoding: "utf8" }));
  assert.equal(result.length, 1);
  node("scripts/test-package.ts", join(dir, result[0].filename));
  console.log("Local candidate checks passed. See docs/production-qualification.md for the separate browser, audit, validator and private workload checks.");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
