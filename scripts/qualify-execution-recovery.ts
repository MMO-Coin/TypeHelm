import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drivers, failures, label, perDriverVersion, scheduleLabel, states, versions } from "../test/fixtures/production/failure-matrix.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const groups = Object.keys(failures) as (keyof typeof failures)[];
const file = (group: keyof typeof failures) => "execution-" + group + (group === "dispute" ? "" : "-failure") + ".test.ts";
const suites = [...groups.map(file), "execution-worker-crash.test.ts", "transaction-coordinator.test.ts"];
interface Suite {
  name: string;
  status: string;
  assertionResults: { title: string; status: string }[];
}

// Count only evidence from this invocation. A filtered run, a missing native
// dependency or a pending test must never produce a qualification report.
function verify(results: Suite[]) {
  assert.deepEqual(results.map((s) => basename(s.name)).sort(), suites.slice().sort());
  for (const suite of results) {
    assert.equal(suite.status, "passed");
    assert.ok(suite.assertionResults.length > 0 && suite.assertionResults.every((t) => t.status === "passed"), suite.name);
  }
  const cases = Object.values(failures).flat();
  assert.equal(new Set(cases).size, 21);
  const evidence = (name: string) => results.find((s) => basename(s.name) === name)!.assertionResults;
  function requireTest(name: string, title: string) {
    assert.equal(evidence(name).filter((t) => t.title === title).length, 1, "Missing or duplicate test " + title);
  }
  for (const version of versions) {
    for (const group of groups) for (const key of failures[group]) requireTest(file(group), label(version, key));
    for (const driver of drivers) requireTest(file("storage"), scheduleLabel(version, driver) + " full");
    requireTest(file("delivery"), "v" + version + " protected response loss during authorization expiry");
    for (const sponsored of [false, true])
      requireTest(
        "transaction-coordinator.test.ts",
        "settles one signed v" + version + " transfer batch after acceptance and a crash (sponsored " + sponsored + ")",
      );
  }
  requireTest("execution-worker-crash.test.ts", "keeps a committed submitting row across forced worker death and reconciles it once");
  const schedules = versions.length * drivers.length * perDriverVersion;
  assert.ok(schedules >= 10000);
  return { schema: 1, versions, drivers, states, cases, schedules, perDriverVersion, tests: results.reduce((n, s) => n + s.assertionResults.length, 0) };
}

const dir = mkdtempSync(join(tmpdir(), "typehelm-qualification-"));
try {
  const path = join(dir, "results.json");
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      ...suites.map((name) => "test/integrations/" + name),
      "--maxWorkers=2",
      "--reporter=json",
      "--outputFile=" + path,
    ],
    {
      cwd: root,
      env: { ...process.env, NO_DNA: "1", CI_REQUIRE_ALL: "twins,programs", TYPEHELM_FAULT_SWEEP: "1" },
      encoding: "utf8",
      timeout: 900000,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(result.stderr.slice(-2000));
    if (existsSync(path)) {
      const report = JSON.parse(readFileSync(path, "utf8"));
      for (const suite of report.testResults)
        if (suite.status !== "passed") {
          console.error(basename(suite.name), suite.message);
          for (const test of suite.assertionResults) if (test.status !== "passed") console.error(test.title, test.failureMessages?.[0]?.slice(0, 600));
        }
    }
    throw Error("Recovery tests failed");
  }
  const report = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(report.success, true);
  console.log(JSON.stringify(verify(report.testResults), null, 2));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
