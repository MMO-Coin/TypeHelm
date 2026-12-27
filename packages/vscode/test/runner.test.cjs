"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { project } = require("../project.cjs");
const { runProject, testIssues, issue, testRunner } = require("../runner.cjs");

function fixture(t, legacy = false) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "typehelm runner "));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(folder, "demo");
  const put = (name, data = "") => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  const main = put("programs/main.ts"),
    other = put("programs/other.ts"),
    spec = put("tests/test file.test.ts");
  const alias = legacy ? "typesol" : "typehelm";
  put(alias + ".json", JSON.stringify({ programs: { main: "programs/main.ts", other: { path: "programs/other.ts" } } }));
  put("package.json", JSON.stringify({ scripts: { test: "exit 1", build: "exit 1" } }));
  const base = "../node_modules/" + alias;
  put(base + "/package.json", JSON.stringify(legacy ? { name: "@typesol/cli", version: "0.51.0" } : { name: "@typehelm/cli", version: "0.57.0" }));
  put(
    base + "/dist/bin.js",
    [
      'const fs=require("node:fs"),args=process.argv.slice(2);',
      'fs.appendFileSync("calls",JSON.stringify(args)+"\\n");',
      'if(args[0]==="check"){',
      '  const bad=fs.existsSync("invalid");',
      '  console.log(JSON.stringify({ok:!bad,diagnostics:bad?[{file:"programs/main.ts",line:7,column:3,message:"bad type"}]:[]}));',
      "  if(bad)process.exitCode=1;",
      '}else if(fs.existsSync("build-failure")){console.error("programs/other.ts:6:3 - error: bad build");process.exitCode=1;}',
    ].join("\n"),
  );
  const vitest = () =>
    put(
      "../node_modules/vitest/vitest.mjs",
      [
        'import fs from "node:fs";',
        'const file=process.argv[process.argv.indexOf("--outputFile")+1];',
        'fs.appendFileSync("attempts",file+"\\n");',
        'if(fs.existsSync("report"))fs.copyFileSync("report",file);',
        'if(fs.existsSync("exit-error"))process.exitCode=1;',
      ].join("\n"),
    );
  const p = project(folder, main);
  const run = (tests = true, signal = new AbortController().signal) => runProject(p, tests, signal);
  const lines = (name) => fs.readFileSync(path.join(root, name), "utf8").trim().split("\n");
  return { p, main, other, spec, root, run, put, vitest, lines, calls: () => lines("calls").map((x) => JSON.parse(x)) };
}

for (const legacy of [true, false])
  test("build checks every entry with " + (legacy ? "original TypeSOL flags" : "TypeHelm flags"), async (t) => {
    const f = fixture(t, legacy);
    assert.deepEqual(await f.run(false), { ok: true, phase: "Build", issues: [] });
    const calls = f.calls();
    assert.deepEqual(
      calls.map((x) => x[0]),
      ["check", "check", "build"],
    );
    assert.deepEqual(
      calls.slice(0, 2).map((x) => x[1]),
      [f.main, f.other],
    );
    assert.equal(calls[0].includes("--debug"), !legacy);
    assert.deepEqual(calls[2], legacy ? ["build"] : ["build", "--no-setup"]);
  });

test("preflight deduplicates shared errors and stops before building", async (t) => {
  const f = fixture(t);
  f.vitest();
  f.put("invalid");
  const r = await f.run();
  assert.equal(r.ok, false);
  assert.equal(r.phase, "Check");
  assert.deepEqual(r.issues, [{ file: f.main, line: 7, column: 3, length: 1, message: "bad type" }]);
  assert.deepEqual(
    f.calls().map((x) => x[0]),
    ["check", "check"],
  );
});

test("build errors resolve inside the project and stop before tests", async (t) => {
  const f = fixture(t);
  f.vitest();
  f.put("build-failure");
  const r = await f.run();
  assert.equal(r.ok, false);
  assert.equal(r.phase, "Build");
  assert.deepEqual(r.issues, [{ file: f.other, line: 6, column: 3, length: 1, message: "bad build" }]);
  assert(!fs.existsSync(path.join(f.root, "attempts")));
});

test("Vitest stays inside the workspace and is optional for build", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.run(), /Vitest/);
  const file = f.vitest();
  assert.throws(() => testRunner({ ...f.p, folder: f.root }), /Vitest/);
  assert.equal(testRunner(f.p), file);
  assert(!fs.existsSync(path.join(f.root, "calls")));
});

test("test status requires a fresh report, passing tests and a clean exit", async (t) => {
  const f = fixture(t);
  f.vitest();
  const report = {
    success: true,
    numPassedTests: 1,
    numFailedTests: 0,
    testResults: [{ name: f.spec, status: "passed", assertionResults: [{ status: "passed" }] }],
  };
  const write = (patch) => f.put("report", JSON.stringify({ ...report, ...patch }));
  write({});
  assert.equal((await f.run()).ok, true);
  write({ numPassedTests: 0 });
  assert.equal((await f.run()).ok, false);
  write({ testResults: [{ name: "../ignored.ts", status: "failed" }] });
  assert.equal((await f.run()).ok, false);
  f.put("report", "malformed");
  await assert.rejects(f.run(), /test report/);
  write({});
  f.put("exit-error");
  assert.equal((await f.run()).ok, false);
  const paths = f.lines("attempts");
  assert.equal(new Set(paths).size, 5);
  assert(paths.every((file) => !fs.existsSync(path.dirname(file))));
});

test("navigation prefers the assertion and falls back to test or suite", (t) => {
  const f = fixture(t);
  const make = (detail) => ({ status: "failed", fullName: "vault", location: { line: 2, column: 5 }, failureMessages: [detail] });
  const errors = testIssues(f.root, {
    testResults: [
      { name: f.spec, status: "failed", assertionResults: [make("at fn (" + f.spec + ":19:11)"), make("at tests/test file.test.ts:7:3"), make("no stack")] },
      { name: f.main, status: "failed", message: "setup failed" },
      { name: "../other.ts", status: "failed" },
    ],
  });
  assert.deepEqual(
    errors.map((d) => [d.line, d.column]),
    [
      [19, 11],
      [7, 3],
      [2, 5],
      [1, 1],
    ],
  );
  assert.equal(errors[0].file, f.spec);
  assert.match(errors[3].message, /setup failed/);
});

test("diagnostics reject external, linked and generated sources", (t) => {
  const f = fixture(t);
  f.put("../outside/file.ts");
  fs.symlinkSync(path.resolve(f.root, "../outside"), path.join(f.root, "linked"), "junction");
  for (const name of ["../outside/file.ts", "linked/file.ts", "target/file.ts", "main.d.ts", "node_modules/file.ts", "missing.ts"]) {
    if (name.startsWith("target") || name.startsWith("node_modules") || name.endsWith(".d.ts")) f.put(name);
    assert.equal(issue(f.root, name, 2, 3, "unsafe"), undefined);
  }
});

test("cancel before starting leaves no compiler or test calls", async (t) => {
  const f = fixture(t);
  f.vitest();
  await assert.rejects(f.run(true, AbortSignal.abort()), { name: "AbortError" });
  assert(!fs.existsSync(path.join(f.root, "calls")));
});
