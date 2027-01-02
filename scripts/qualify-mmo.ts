import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const programs = ["amm", "core", "launch", "vault", "match", "simdex", "simmulti", "simtriple"] as const;
const suites = ["core", "launch", "vault", "match", "protection", "fee-routing", "depth", "consensus", "liquidity-stream"];
const linked = new Set(["core", "launch", "vault", "match"]);
const output = (name: string) => ".scratch/" + (name === "amm" ? "sbf" : name);
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
// The layout baseline records the compiler that produced it. Each rehearsal pins its own candidate.
export const candidateVersion: string = read(join(root, "test/fixtures/adoption/migration-scenarios.json")).compiler;
export const pins = read(join(root, "test/fixtures/execution/mmo-layouts.json"));

interface Idl {
  address: string;
  metadata: { name: string };
  instructions: { accounts: { pda?: unknown }[] }[];
  accounts: unknown[];
  errors: unknown[];
}

// Only the fresh program IDs vary between runs. Compare the raw files too.
export function layout(idl: Idl, names: ReadonlyMap<string, string>) {
  return {
    instructions: idl.instructions.length,
    accounts: idl.accounts.length,
    pdas: idl.instructions.flatMap((i) => i.accounts.filter((a) => a.pda)).length,
    errors: idl.errors.length,
    sha256: digest(JSON.stringify(idl, (_, v) => (typeof v === "string" && names.has(v) ? "@" + names.get(v) : v))),
  };
}

export function snapshot(source: string, dest?: string, includeReference = false) {
  const hash = createHash("sha256");
  for (const dir of ["integration", "src"]) {
    if (dest) mkdirSync(join(dest, dir), { recursive: true });
    const files = readdirSync(join(source, dir), { withFileTypes: true })
      .filter(
        (f) =>
          f.isFile() && (/\.(ts|mjs)$/.test(f.name) || (includeReference && dir === "integration" && /^(?:Cargo\.(?:toml|lock)|[\w-]+\.rs)$/.test(f.name))),
      )
      .map((f) => f.name)
      .sort();
    for (const file of files) {
      const path = join(dir, file);
      const bytes = readFileSync(join(source, path));
      hash.update(path + "\0" + digest(bytes));
      if (dest) writeFileSync(join(dest, path), bytes);
    }
  }
  // No package scripts, wallet files, market data or prior build artifacts.
  if (dest) writeFileSync(join(dest, "package.json"), JSON.stringify({ type: "module", private: true }));
  return hash.digest("hex");
}

export function adaptVersion(file: string, code: string) {
  const pattern = /assert\.equal\((?:manifest\.compiler|build\.compiler|read\(resolve\(root, 'package.json'\)\)\.version), '0\.55\.0'\)/g;
  const matches = code.match(pattern);
  assert.equal(matches?.length, file === "lite.mjs" ? 2 : 3, "Review MMO compiler guards in " + file);
  return code.replace(pattern, (s) => s.replace("0.55.0", candidateVersion));
}

function run(cwd: string, compiler: string, args: string[], scratch?: string) {
  const { HOME, PATH, TYPEHELM_SBF_SDK } = process.env;
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 300000,
    env: {
      HOME,
      PATH,
      TYPEHELM_SBF_SDK,
      TMPDIR: scratch,
      TYPEHELM_ROOT: existsSync(join(cwd, "node_modules/@typehelm/cli")) ? undefined : compiler,
      NO_DNA: "1",
      NO_COLOR: "1",
      TYPEHELM_MMO_OBSERVE: args[0] === "--import" ? "1" : "0",
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    // Keep the private test output in the local terminal on explicit request only.
    if (process.env.TYPEHELM_MMO_DEBUG === "1") {
      const failures = result.stdout.match(/^not ok .*(?:\n.*){0,16}/gm);
      console.error(failures?.join("\n").slice(0, 4000) ?? result.stdout.slice(-4000), result.stderr.slice(-1500));
    }
    throw Error(
      "MMO check failed in " +
        basename(cwd) +
        " (" +
        args
          .slice(0, 3)
          .map((a) => basename(a))
          .join(" ") +
        "). Set TYPEHELM_MMO_DEBUG=1 locally for details.",
    );
  }
  return result.stdout.trim();
}

export function build(cwd: string, compiler: string, version: string, previous?: string, includeReference = false) {
  const targets = includeReference ? [...programs, "simfee"] : programs;
  const cli = join(compiler, read(join(compiler, "package.json")).bin.typehelm);
  assert.equal(read(join(compiler, "package.json")).version, version);
  assert.equal(run(cwd, compiler, [cli, "--version"]), version);
  for (const name of targets) {
    const dir = join(cwd, output(name));
    mkdirSync(dir, { recursive: true });
    if (previous) {
      const file = name + "-keypair.json";
      copyFileSync(join(previous, output(name), file), join(dir, file));
    }
  }
  run(cwd, compiler, ["integration/link.mjs"]);
  const artifacts = new Map<string, { idl: Idl; raw: string; binary: string; source: string; tools: string }>();
  for (const name of targets) {
    const file = (linked.has(name) ? ".scratch/linked/" : "integration/") + name + ".ts";
    run(cwd, compiler, [cli, "build", file, "--out", output(name), "--sbpf", "v0", "--toolchain-strict"]);
    const base = join(cwd, output(name), name);
    const manifest = read(base + ".build.json");
    const binary = digest(readFileSync(base + ".so"));
    const source = digest(readFileSync(join(cwd, file)));
    assert.equal(manifest.compiler, version);
    assert.equal(manifest.sbpf, "v0");
    assert.equal(manifest.binary, binary);
    assert.equal(manifest.sources[name + ".ts"], source);
    const idl = read(base + ".json");
    assert.equal(idl.metadata.name, name);
    artifacts.set(name, {
      idl,
      raw: digest(readFileSync(base + ".json")),
      binary,
      source,
      tools: JSON.stringify([manifest.clang, manifest.platformTools, manifest.typescript]),
    });
  }
  return artifacts;
}

export function integerTrace(amm: boolean) {
  const hash = createHash("sha256");
  let amounts = 0,
    codeRange = 0,
    rows = 0;
  const record = (value: unknown) => {
    if (typeof value === "bigint") {
      amounts++;
      hash.update("b" + value + ";");
    } else if (typeof value === "number" && Number.isInteger(value) && value >= 5000 && value < 7000) {
      codeRange++;
      hash.update("e" + value + ";");
    } else if (amm && typeof value === "string" && /^\d+( \d+){2,3}$/.test(value)) {
      rows++;
      hash.update("r" + value + ";");
    }
  };
  return { record, finish: () => ({ amounts, codeRange, rows, sha256: hash.digest("hex") }) };
}

// Loaded only in disposable MMO test processes. Preserve every original assertion,
// then record scalar amounts, balance tuples, numbers in the error range and AMM rows.
function observe(file: string) {
  const { record, finish } = integerTrace(file === "lite.mjs");
  const equal: typeof assert.equal = assert.equal,
    deepEqual: typeof assert.deepEqual = assert.deepEqual;
  Object.assign(assert, {
    equal(...args: Parameters<typeof equal>) {
      equal(...args);
      record(args[0]);
    },
    deepEqual(...args: Parameters<typeof deepEqual>) {
      deepEqual(...args);
      if (Array.isArray(args[0])) args[0].forEach(record);
    },
  });
  process.once("exit", () => writeFileSync(join(".scratch", file + ".trace"), JSON.stringify(finish())));
}

export function replay(cwd: string, compiler: string, scratch?: string) {
  const preload = ["--import", import.meta.url];
  const lite = run(cwd, compiler, [...preload, "integration/lite.mjs"]);
  assert.match(lite, /LiteSVM agreement 1018 program rejections 10\b/);
  const files = suites.map((name) => name + ".test.mjs");
  const tap = run(cwd, compiler, [...preload, "--test", "--test-reporter=tap", "--test-concurrency=2", ...files.map((file) => "integration/" + file)], scratch);
  const tests = Array.from(tap.matchAll(/^ok \d+ - (.*)$/gm), (m) => m[1]);
  assert.match(tap, /^# skipped 0$/m);
  assert.equal(tests.length, Number(tap.match(/^# pass (\d+)$/m)?.[1]));
  assert.ok(tests.length >= 152, "Incomplete offline suite");
  for (const title of [
    "partial opening",
    "atomic final buy",
    "two LPs",
    "creator entitlement",
    "treasury follows",
    "full refund",
    "one-atom short second hop",
    "restarted worker reconciles",
  ]) {
    assert.ok(
      tests.some((t) => t.includes(title)),
      "Missing workload " + title,
    );
  }
  const traces = Object.fromEntries(["lite.mjs", ...files].map((file) => [file, read(join(cwd, ".scratch", file + ".trace"))]));
  assert.equal(traces["lite.mjs"].rows, 1008);
  assert.equal(traces["lite.mjs"].codeRange, 10);
  for (const suite of linked) assert.ok(traces[suite + ".test.mjs"].amounts > 0, "No amounts observed for " + suite);
  return { tests, traces };
}

export function qualify(mmoRoot: string, baselineRoot: string) {
  const source = realpathSync(mmoRoot),
    baseline = realpathSync(baselineRoot);
  assert.notEqual(baseline, realpathSync(root));
  assert.equal(pins.schema, 1);
  assert.equal(pins.baseline, "0.55.0");
  assert.equal(pins.candidate, "0.60.0");
  assert.deepEqual(Object.keys(pins.programs), programs);
  const work = mkdtempSync(join(tmpdir(), "typehelm-mmo-"));
  try {
    const before = join(work, "baseline"),
      after = join(work, "candidate");
    const input = snapshot(source, before);
    assert.equal(snapshot(source), input, "MMO inputs changed during snapshot");
    assert.equal(snapshot(before, after), input);
    for (const file of ["market.mjs", "lite.mjs"]) {
      const path = join(after, "integration", file);
      writeFileSync(path, adaptVersion(file, readFileSync(path, "utf8")));
    }
    const a = build(before, baseline, pins.baseline);
    const b = build(after, root, candidateVersion, before);
    const names = new Map(Array.from(a, ([name, { idl }]) => [idl.address, name]));
    assert.equal(names.size, programs.length);
    const artifacts: Record<string, { binary: string; idl: string }> = {};
    for (const name of programs) {
      const left = a.get(name)!,
        right = b.get(name)!;
      assert.equal(right.source, left.source, name + " linked inputs");
      assert.equal(right.tools, left.tools, name + " toolchain");
      assert.deepEqual(layout(left.idl, names), pins.programs[name], name + " frozen layout");
      assert.equal(right.raw, left.raw, name + " IDL mismatch");
      assert.equal(right.binary, left.binary, name + " binary difference requires review");
      artifacts[name] = { binary: left.binary, idl: left.raw };
    }
    const reference = replay(before, baseline);
    const candidate = replay(after, root);
    assert.deepEqual(candidate.tests, reference.tests, "Offline workload list changed");
    assert.deepEqual(candidate.traces, reference.traces, "Integer or error traces changed");
    return { input, baseline: pins.baseline, candidate: candidateVersion, artifacts, offlineTests: reference.tests.length, traces: reference.traces };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { TYPEHELM_MMO_ROOT, TYPEHELM_MMO_BASELINE } = process.env;
  if (!TYPEHELM_MMO_ROOT || !TYPEHELM_MMO_BASELINE) throw Error("Set TYPEHELM_MMO_ROOT and TYPEHELM_MMO_BASELINE");
  console.log(JSON.stringify(qualify(TYPEHELM_MMO_ROOT, TYPEHELM_MMO_BASELINE), null, 2));
} else if (process.argv[1] && process.env.TYPEHELM_MMO_OBSERVE === "1" && /^(lite|[a-z-]+\.test)\.mjs$/.test(basename(process.argv[1]))) {
  observe(basename(process.argv[1]));
}
