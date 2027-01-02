/** Ten clean profiles per interruption, version and engine. No retries. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const cwd = fileURLToPath(new URL("../", import.meta.url));

const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
type Spec = {
  title: string;
  tests: { projectName: string; annotations: { type: string; description: string }[]; results: { status: string; error?: { message?: string } }[] }[];
};
type Suite = { specs: Spec[]; suites?: Suite[] };
function flatten(suite: Suite): Spec[] {
  return [...suite.specs, ...(suite.suites ?? []).flatMap(flatten)];
}
export type ColdSample = { engine: string; version: number; stage: string; openMs: number; inspectMs: number; resumeMs: number };
export function qualifyWalletRecovery(observe?: (sample: ColdSample) => void) {
  const temp = mkdtempSync(join(tmpdir(), "typehelm-cold-"));
  const report = join(temp, "report.json");
  try {
    const run = spawnSync(
      process.execPath,
      [
        cli,
        "test",
        "--config=playwright.execution.config.ts",
        "--grep=browser restart after",
        "--workers=3",
        "--repeat-each=10",
        "--retries=0",
        "--reporter=json",
        "--output=" + join(temp, "profiles"),
      ],
      { cwd, env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report }, stdio: ["ignore", "ignore", "inherit"] },
    );
    if (run.error) throw run.error;
    const parsed = JSON.parse(readFileSync(report, "utf8"));
    const specs: Spec[] = parsed.suites.flatMap(flatten);
    const matrix = [];
    for (const engine of ["chromium", "firefox", "webkit"])
      for (const version of [0, 1]) {
        const timings: number[] = [];
        for (const stage of ["signed", "accepted"]) {
          const tests = specs
            .filter((s) => s.title === "v" + version + " browser restart after " + stage)
            .flatMap((s) => s.tests)
            .filter((t) => t.projectName === engine);
          assert.equal(tests.length, 10);
          for (const t of tests) {
            const annotation = t.annotations.find((a) => a.type === "cold-open");
            assert(
              t.results.length === 1 && t.results[0].status === "passed",
              JSON.stringify({ engine, version, stage, open: annotation?.description, error: t.results[0].error?.message?.slice(0, 300) }),
            );
            assert(annotation, "Missing open measurements");
            const events = JSON.parse(annotation.description);
            assert.equal(events.length, 1);
            const [event] = events;
            assert(event.result === "ok" && Number.isFinite(event.elapsedMs) && event.elapsedMs >= 0);
            if (observe) {
              const measurements = t.annotations.filter((a) => a.type === "recovery");
              assert.equal(measurements.length, 1);
              const { inspectMs, resumeMs } = JSON.parse(measurements[0].description);
              observe({ engine, version, stage, openMs: event.elapsedMs, inspectMs, resumeMs });
            }
            timings.push(event.elapsedMs);
          }
        }
        timings.sort((a, b) => a - b);
        matrix.push({ engine, version, signed: 10, accepted: 10, openMs: { p50: timings[9], p95: timings[18], max: timings[19] } });
      }
    assert.equal(run.status, 0);
    return { cycles: 120, retries: 0, matrix };
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(qualifyWalletRecovery(), null, 2));
