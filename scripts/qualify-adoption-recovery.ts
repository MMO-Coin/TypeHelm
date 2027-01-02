import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expanded, partitions, workers, raceLabel } from "../test/fixtures/adoption/failure-matrix.ts";
import { perDriverVersion } from "../test/fixtures/production/failure-matrix.ts";

const required = {
  "adoption-failure.test.ts": partitions.map((p) => p.title + " full"),
  "adoption-concurrency.test.ts": workers.map(raceLabel),
};
type Suite = { name: string; status: string; assertionResults: { title: string; status: string }[] };
export function validateRecovery(original: number, suites: Suite[]) {
  assert.equal(original, 10368);
  assert.equal(expanded, 51840);
  assert.deepEqual(suites.map((s) => basename(s.name)).sort(), Object.keys(required).sort());
  for (const [file, titles] of Object.entries(required)) {
    const suite = suites.find((s) => basename(s.name) === file)!;
    assert.equal(suite.status, "passed");
    assert(suite.assertionResults.every((t) => t.status === "passed"));
    assert.equal(new Set(titles).size, titles.length);
    assert.deepEqual(suite.assertionResults.map((t) => t.title).sort(), [...titles].sort());
  }
  return {
    schema: 1,
    original,
    expanded,
    total: original + expanded,
    partitions: partitions.length,
    perPartition: perDriverVersion,
    workers,
    roundsPerWorkerCount: 20,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "adoption-recovery-"));
  try {
    const path = join(dir, "report.json");
    const run = (...args: string[]) =>
      execFileSync(process.execPath, args, {
        cwd,
        timeout: 1200000,
        encoding: "utf8",
        env: { ...process.env, TYPEHELM_ADOPTION_SWEEP: "1", NO_DNA: "1" },
        stdio: ["ignore", "pipe", "inherit"],
      });
    const original = JSON.parse(run("scripts/qualify-execution-recovery.ts"));
    run(
      "node_modules/vitest/vitest.mjs",
      "run",
      ...Object.keys(required).map((file) => "test/integrations/" + file),
      "--reporter=json",
      "--outputFile=" + path,
      "--maxWorkers=2",
    );
    const report = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(report.success, true);
    console.log(JSON.stringify(validateRecovery(original.schedules, report.testResults), null, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
