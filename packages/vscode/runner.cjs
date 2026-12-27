"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFile } = require("node:child_process");
const { stripVTControlCharacters: clean } = require("node:util");
const { check, programFile, resolveCli } = require("./project.cjs");

// Resolve Vitest relative to this project, never through a global binary or a package manager.
function testRunner(p) {
  for (let dir = p.root; ; dir = path.dirname(dir)) {
    const runner = path.join(dir, "node_modules", "vitest", "vitest.mjs");
    if (fs.existsSync(runner)) return runner;
    if (dir === p.folder || dir === path.dirname(dir)) break;
  }
  throw Error("Install the project's Vitest and LiteSVM dependencies first.");
}

// Never turn a path printed by a test into a link outside the project.
function issue(root, file, line, column, message, length = 1) {
  if (typeof file !== "string" || typeof message !== "string") return;
  const source = path.resolve(root, file);
  if (!programFile(root, source)) return;
  try {
    if (!programFile(fs.realpathSync(root), fs.realpathSync(source)) || !fs.statSync(source).isFile()) return;
  } catch {
    return;
  }
  const index = (n) => (Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff ? n : 1);
  return { file: source, line: index(line), column: index(column), length: Math.min(index(length), 200), message: clean(message).slice(0, 3000) };
}

function testIssues(root, report) {
  const issues = [];
  for (const suite of report.testResults) {
    const failed = suite.assertionResults?.filter((t) => t.status === "failed") ?? [];
    if (!failed.length && suite.status === "failed") failed.push({ title: "Test suite failed", failureMessages: [suite.message] });
    for (const t of failed) {
      const detail = clean(t.failureMessages?.filter(Boolean).join("\n") || suite.message || "Test failed");
      const name = String(suite.name).replaceAll("\\", "/");
      const relative = path.relative(root, name).replaceAll("\\", "/");
      let line = t.location?.line,
        column = t.location?.column;
      for (const frame of detail.replaceAll("\\", "/").split("\n")) {
        const location = /:(\d+):(\d+)\)?\s*$/.exec(frame);
        if (!location) continue;
        const prefix = frame.slice(0, location.index);
        if (prefix.endsWith(name) || prefix.endsWith(" " + relative) || prefix.endsWith("(" + relative) || prefix === relative) {
          line = Number(location[1]);
          column = Number(location[2]);
          break;
        }
      }
      const d = issue(root, suite.name, line, column, (t.fullName || t.title) + "\n" + detail);
      if (d) issues.push(d);
    }
  }
  return issues;
}

function execute(root, args, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      args,
      {
        cwd: root,
        windowsHide: true,
        signal,
        timeout: 300000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NO_COLOR: "1" },
      },
      (err, stdout, stderr) => {
        if (signal.aborted) return reject(signal.reason);
        if (err && !Number.isInteger(err.code))
          return reject(Error(err.killed ? "Process stopped or timed out." : "Could not run the local tool. " + err.code));
        resolve({ ok: !err, stdout, stderr: clean(stderr) });
      },
    );
    child.stdin?.end();
  });
}

// Use the CLI's own workspace settings and locks. Tests only start after a successful build.
async function runProject(p, tests, signal, log = () => {}) {
  const sdk = resolveCli(p);
  const vitest = tests ? testRunner(p) : undefined;
  log("Checking " + p.entries.length + " program(s) with " + sdk.alias + " " + sdk.version);
  const problems = new Map();
  let errors = 0;
  for (const entry of p.entries) {
    signal.throwIfAborted();
    for (const row of await check(p.root, sdk, entry, [], signal)) {
      errors++;
      const d = issue(p.root, row.file, row.line, row.column, row.message, row.length);
      if (d) problems.set(JSON.stringify(d), d);
    }
  }
  if (errors) return { ok: false, phase: "Check", issues: [...problems.values()] };
  log("Building programs");
  const args = [sdk.cli, "build"];
  if (sdk.noSetup) args.push("--no-setup");
  const build = await execute(p.root, args, signal);
  log(clean(build.stdout + build.stderr).trim());
  if (!build.ok) {
    const issues = [];
    for (const m of build.stderr.matchAll(/^(.+\.ts):(\d+):(\d+)\s*[-:]\s*(?:error:\s*)?(.+)$/gm)) {
      const d = issue(p.root, m[1], Number(m[2]), Number(m[3]), m[4]);
      if (d) issues.push(d);
    }
    return { ok: false, phase: "Build", issues };
  }
  if (!tests) return { ok: true, phase: "Build", issues: [] };
  log("Running project tests in Vitest");
  // Vitest 5 writes JSON to disk by default. Never read another run's report.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "typehelm-results-"));
  const file = path.join(dir, "results.json");
  let report, result;
  try {
    result = await execute(p.root, [vitest, "run", "--reporter=json", "--outputFile", file, "--includeTaskLocation", "--no-color"], signal);
    if (result.stderr) log(result.stderr.trim());
    try {
      report = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      log(clean(result.stdout).slice(-3000));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  if (!Array.isArray(report?.testResults)) throw Error("Vitest did not produce a test report. Check the TypeHelm output.");
  const issues = testIssues(p.root, report);
  const passed = report.numPassedTests;
  const summary = passed + " passed, " + report.numFailedTests + " failed, " + (report.numPendingTests ?? 0) + " skipped";
  log(summary);
  if (!passed && !issues.length) log("No tests passed. Check the project dependencies and Vitest configuration.");
  if (process.platform === "win32" && !result.ok && issues.some((x) => /litesvm|native binding/i.test(x.message)))
    log("For native LiteSVM, open this project in VS Code with WSL and install its Linux dependencies.");
  const failedSuite = report.testResults.some((s) => s.status === "failed" || s.assertionResults?.some((t) => t.status === "failed"));
  return {
    phase: "Tests",
    ok:
      result.ok &&
      report.success === true &&
      Number.isSafeInteger(passed) &&
      passed > 0 &&
      report.numFailedTests === 0 &&
      report.testResults.length > 0 &&
      !failedSuite,
    summary,
    issues,
  };
}
module.exports = { runProject, testIssues, issue, testRunner };
