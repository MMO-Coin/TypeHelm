/** Local release checks. Keep raw Vitest output, local paths and generated keys out of the release summary. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

type Result = { name: string; status: string; assertionResults: { status: string }[] };
type Report = { success: boolean; testResults: Result[] };

export function summarize(report: Report, expected: string[], root: string) {
  assert(report.success && expected.length, "Missing or failed test group");
  assert.deepEqual(report.testResults.map((r) => path.relative(root, r.name)).sort(), [...expected].sort(), "Unexpected test file selection");
  let passed = 0;
  for (const file of report.testResults) {
    assert(
      file.status === "passed" && file.assertionResults.length && file.assertionResults.every((t) => t.status === "passed"),
      "Failed, empty or skipped tests in " + file.name,
    );
    passed += file.assertionResults.length;
  }
  return { files: expected.length, passed };
}

async function preflight() {
  const root = process.cwd();
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  const checkTree = () => {
    assert.equal(git("status", "--porcelain", "--untracked-files=all"), "", "Commit changes before running the preflight");
    assert.equal(git("rev-parse", "HEAD"), commit, "HEAD changed during the run");
  };
  checkTree();
  const { name, version } = read("package.json");
  const seed = Number(process.env.FUZZ_SEED ?? 52003);
  const v16Workers = Number(process.env.TYPEHELM_V16_WORKERS ?? 1);
  assert(Number.isInteger(v16Workers) && v16Workers >= 1 && v16Workers <= 4, "Expected 1 to 4 Percolator workers");
  assert(Number.isSafeInteger(seed) && seed > 0 && seed <= 0x7fffffff, "Invalid fuzz seed");
  const env = {
    ...process.env,
    CI_REQUIRE_ALL: "1",
    TYPEHELM_TOOLCHAIN: "strict",
    TYPEHELM_DOCKER_TESTS: "1",
    FUZZ_SEED: String(seed),
    PERCOLATOR_V16_SEED: String(seed),
    FUZZ_RUNS: "500",
    FUZZ_STEPS: "300",
    RAYON_NUM_THREADS: "1",
    SOLANA_RAYON_THREADS: "1",
  };
  const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { stdio: "inherit", env });
  const script = (file: string, ...args: string[]) => run(process.execPath, "scripts/" + file + ".ts", ...args);
  const output = path.resolve("out", "candidate");
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(path.join(output, version + "-"));
  const work = mkdtempSync(path.join(tmpdir(), "typehelm-preflight-"));
  try {
    run("pnpm", "install", "--frozen-lockfile");
    run("pnpm", "audit", "--audit-level", "high");
    run("pnpm", "audit", "--prod", "--audit-level", "high");
    run("pnpm", "build");
    const { TESTED_TOOLCHAIN, V3_TOOLCHAIN } = await import("../dist/compiler/toolchain.js");
    for (const doc of ["llms", "language-builtins", "audit-stats", "readme-bench"]) script(doc, "--check");
    script("playground", "--check");
    run("pnpm", "demo:build");
    if (process.env.TYPEHELM_V3_LLVM) run("bash", "scripts/build-xp.sh");
    run("bash", "scripts/build-xp.sh", "--docker");
    script("release-check", version, "--candidate", "--out", dir);
    const archive = "typehelm-cli-" + version + ".tgz";
    const file = path.join(dir, archive);
    const sha256 = hash(file);
    assert.equal(readFileSync(file + ".sha256", "utf8").trim(), sha256 + "  " + archive);
    script("test-package", file);
    const current = "test/golden/binaries.json";
    const legacy = "test/golden/typesol-0.51.0.json";
    const baseline = read(legacy);
    assert.equal(baseline.sources.commit, read("releases/0.51.0.json").commit);
    const sources = path.join(work, "upstream");
    mkdirSync(sources);
    const tar = path.join(work, "sources.tar");
    run("git", "archive", "--output", tar, baseline.sources.commit, "examples", "showcase/mainnet", "showcase/program-examples");
    run("tar", "-xf", tar, "-C", sources);
    script("release-manifest", "--check", current);
    const comparison = execFileSync(process.execPath, ["scripts/release-manifest.ts", "--check", legacy, "--sources", sources], { encoding: "utf8", env });
    console.log(comparison);
    const diff = path.join(dir, "binary-diff.txt");
    writeFileSync(diff, `TypeSOL ${baseline.compiler} to TypeHelm ${version} (${commit})\nSources: ${baseline.sources.commit}\n${comparison}`);
    const manifest = path.join(dir, "manifest.json");
    script("release-manifest", "--out", manifest);
    assert.equal(read(manifest).sources.commit, commit);
    assert.equal(read(manifest).compiler, version);
    let v3Programs = 0;
    if (process.env.TYPEHELM_V3_LLVM) {
      const { build } = await import("../dist/compiler/index.js");
      const { containerBuild, ensureTypeHelmImage } = await import("../dist/tools/docker.js");
      const { LiteSVM } = await import("litesvm");
      const id = read("demo/typehelm.json").programs.reward.address;
      // Mount only the tracked fixtures from this checkout, including their relative imports.
      const fixtures = path.join(work, "v3-sources");
      mkdirSync(fixtures);
      run("git", "archive", "--output", tar, commit, "examples", "showcase/mainnet", "showcase/program-examples");
      run("tar", "-xf", tar, "-C", fixtures);
      const entries = Object.keys(baseline.programs);
      const image = ensureTypeHelmImage(undefined, console.error, "v3");
      const docker = containerBuild(
        image,
        fixtures,
        entries.map((file, i) => ({ entry: path.join(fixtures, file), outDir: path.join(work, "docker-v3", String(i)), address: id, sbpf: "v3" })),
      );
      for (const [i, entry] of entries.entries()) {
        const result = build(entry, path.join(work, "v3"), id, { sbpf: "v3" });
        assert.equal(readFileSync(result.soPath).readUInt32LE(48), 3, entry);
        assert.equal(hash(docker[i]!.soPath), result.manifest.binary, `Docker v3 binary differs for ${entry}`);
        const svm = new LiteSVM();
        svm.addProgramFromFile(id, result.soPath);
        assert(svm.getAccount(id).exists, entry);
        v3Programs++;
      }
      console.log(`Matched Docker and local builds for ${v3Programs} SBPF v3 programs and loaded them in LiteSVM`);
    }
    const tests = git("ls-files", "test/*.test.ts", "showcase/*.test.ts").split("\n");
    const group = (name: string) => (name.startsWith("test/") ? "core" : name.startsWith("showcase/test/percolator-v16-") ? "percolatorV16" : "showcase");
    let dockerTests = 0;
    const suite = (key: string, workers: number) => {
      const files = tests.filter((f) => group(f) === key);
      const report = path.join(work, key + ".json");
      run(
        process.execPath,
        "node_modules/vitest/vitest.mjs",
        "run",
        ...files,
        "--maxWorkers=" + workers,
        "--testTimeout=300000",
        "--reporter=default",
        "--reporter=json",
        "--outputFile.json=" + report,
      );
      const data: Report = read(report);
      if (key === "core") {
        dockerTests = data.testResults.find((f) => path.relative(root, f.name) === "test/cli/docker.test.ts")?.assertionResults.length ?? 0;
        assert(dockerTests > 0, "Docker checks missing");
      }
      return summarize(data, files, root);
    };
    const groups = { core: suite("core", 4), showcase: suite("showcase", 4), percolatorV16: suite("percolatorV16", v16Workers) };
    assert.equal(hash(file), sha256, "Archive changed during testing");
    checkTree();
    const result = {
      commit,
      compiler: name,
      version,
      platform: process.platform + "-" + process.arch,
      node: process.version,
      seed,
      dockerTests,
      testedToolchain: TESTED_TOOLCHAIN,
      ...(v3Programs ? { v3: { programs: v3Programs, dockerMatched: v3Programs, toolchain: V3_TOOLCHAIN } } : {}),
      archive: { file: archive, sha256 },
      manifest: { file: path.basename(manifest), sha256: hash(manifest) },
      comparison: { file: path.basename(diff), sha256: hash(diff) },
      groups,
      passed: Object.values(groups).reduce((n, g) => n + g.passed, 0),
      files: tests.length,
      failed: 0,
      skipped: 0,
      starters: ["counter", "vault", "escrow", ...Object.keys((await import("../dist/create.js")).applications)],
      golden: Object.keys(read(current).programs).length,
      legacy: { commit: baseline.sources.commit, programs: Object.keys(baseline.programs).length, platformTools: baseline.toolchain.platformTools },
    };
    writeFileSync(path.join(dir, "verification.json"), JSON.stringify(result, null, 2) + "\n");
    console.log("Verified candidate in " + dir);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await preflight();
