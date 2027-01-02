import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { benchmarkStorage } from "./bench-execution-storage.ts";
import { benchmarkConcurrency } from "./bench-execution-concurrency.ts";
import { checkPackage, describeTarball, lockProblems } from "./release-check.ts";
import { checkInstallation, scenarios } from "./mmo-rehearsal-bank.ts";
import { build, replay, snapshot } from "./qualify-mmo.ts";
import { sdkRoot } from "./mmo-public.ts";
import { workers } from "../test/fixtures/adoption/failure-matrix.ts";

export function checkLock(text: string) {
  const body = text.replaceAll("\r\n", "\n").split("\npackages:\n")[1]?.split("\nsnapshots:\n")[0];
  assert(body, "Expected a pnpm package inventory");
  const entries = body.split(/^  \S.*:$/m).slice(1);
  assert(entries.length > 0);
  for (const item of entries) {
    const pins = item.match(/^    resolution:.*$/gm);
    assert(pins?.length === 1 && /^    resolution: \{integrity: sha512-[A-Za-z0-9+/]{86}==\}$/.test(pins[0]), "Review dependency resolution");
  }
  return entries.length;
}

function inspectPackage(work: string) {
  const text = readFileSync(join(sdkRoot, "package.json"), "utf8");
  const pkg = JSON.parse(text);
  const lock = readFileSync(join(sdkRoot, "docker/deps/typehelm", pkg.version + ".lock.json"), "utf8");
  assert.deepEqual(lockProblems(lock, pkg.dependencies), []);
  const resolutions = checkLock(readFileSync(join(sdkRoot, "pnpm-lock.yaml"), "utf8"));
  const args = ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", work];
  const windows = process.platform === "win32";
  if (windows) args.unshift(join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"));
  const [pack] = JSON.parse(execFileSync(windows ? process.execPath : "npm", args, { cwd: sdkRoot, encoding: "utf8" }));
  const { files, tarball } = describeTarball(readFileSync(join(work, pack.filename)), pack.filename);
  checkPackage(text, pkg.version, true, files);
  assert.equal(new Set(files.map((f) => f.path)).size, files.length);
  for (const { path } of files)
    assert(
      !/(^|\/)(?:\.env(?:\.|$)|node_modules\/|target\/|\.scratch\/)|(?:-keypair\.json|\.sqlite(?:-wal|-shm)?|\.pem|\.log)$/i.test(path),
      "Unexpected private artifact",
    );
  return { resolutions, files: files.length, tarSha256: tarball.tarSha256 };
}

export function qualifyNative(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "typehelm-adoption-mmo-"));
  try {
    const input = snapshot(source, dir, true);
    assert.equal(snapshot(dir, undefined, true), input);
    const programs = build(dir, sdkRoot, scenarios.compiler, undefined, true);
    assert.equal(programs.size, 9);
    const installation = checkInstallation(dir);
    const { tests, traces } = replay(dir, sdkRoot, tmpdir());
    assert.equal(checkInstallation(dir), installation);
    const { rows, codeRange } = traces["lite.mjs"];
    assert(tests.length >= 320 && rows + codeRange >= 1018);
    return { compiler: scenarios.compiler, input, programs: programs.size, tests: tests.length, ammVectors: rows + codeRange, expectedErrors: codeRange };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function benchmark() {
  const dir = mkdtempSync(join(tmpdir(), "typehelm-adoption-bench-"));
  try {
    const output = join(dir, "application.json");
    execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "test/cli/adoption-benchmarks.test.ts"], {
      cwd: sdkRoot,
      timeout: 660000,
      env: { ...process.env, TYPEHELM_ADOPTION_OUTPUT: output },
      stdio: ["ignore", 2, "inherit"],
    });
    const application = JSON.parse(readFileSync(output, "utf8"));
    const { sqlite } = await benchmarkStorage(20);
    const contention = [];
    for (const count of workers) contention.push({ workers: count, ...(await benchmarkConcurrency(20, count)) });
    return { schema: 1, application, sqliteCommitMs: sqlite.writeMs, sqliteReadMs: sqlite.readMs, contention, offlinePackage: inspectPackage(dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  assert(!args.length || (args.length === 2 && args[0] === "--mmo-root" && args[1]), "Expected --mmo-root <trusted local source>");
  console.log(JSON.stringify(args.length ? qualifyNative(resolve(args[1])) : await benchmark(), null, 2));
}
