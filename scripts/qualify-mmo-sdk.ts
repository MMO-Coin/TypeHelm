/** Pack from a built checkout. Run the MMO consumer outside it without an online install. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appPackages, linkPackage } from "./mmo-public.ts";
import { checkPublicWorkloads } from "./mmo-workloads.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const privateRun = args.length === 1 && args[0] === "--private";
assert(args.length === 0 || privateRun, "Usage: pnpm qualify:mmo-sdk [--private]");
const { HOME, PATH, TYPEHELM_SBF_SDK, TYPEHELM_MMO_ROOT, TYPEHELM_MMO_BASELINE, TYPEHELM_MMO_DEBUG } = process.env;
if (privateRun) assert(TYPEHELM_MMO_ROOT && TYPEHELM_MMO_BASELINE, "Both private MMO inputs are required");
const work = realpathSync(mkdtempSync(join(tmpdir(), "typehelm-consumer-")));
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
try {
  const pack = JSON.parse(
    execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--offline", "--pack-destination", work], { cwd: root, encoding: "utf8" }),
  );
  assert.equal(pack.length, 1);
  const archive = join(work, pack[0].filename);
  const sdk = join(work, "node_modules/@typehelm/cli");
  mkdirSync(sdk, { recursive: true });
  execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", sdk]);
  const pkg = read(join(sdk, "package.json"));
  assert.equal(pkg.name, "@typehelm/cli");
  writeFileSync(join(work, "package.json"), JSON.stringify({ private: true, type: "module" }));
  // Resolve peers and their native bindings from the locked local install.
  for (const name of new Set([...appPackages, ...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies), "@types/node"]))
    linkPackage(work, name, join(root, "node_modules", name));
  const scripts = [
    "mmo-adapter",
    "mmo-consumer",
    "mmo-public",
    "mmo-record",
    "mmo-shadow",
    "mmo-workloads",
    "qualify-mmo",
    "qualify-mmo-execution",
    "qualify-mmo-workloads",
  ];
  for (const path of [...scripts.map((s) => "scripts/" + s + ".ts"), "test/fixtures/execution/mmo-layouts.json"]) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    copyFileSync(join(root, path), join(work, path));
  }
  const env = { HOME, PATH, TYPEHELM_SBF_SDK, NO_DNA: "1", NO_COLOR: "1", TYPEHELM_MMO_DEBUG };
  writeFileSync(
    join(work, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        target: "ES2022",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        types: ["node"],
      },
      include: ["scripts/*.ts"],
    }),
  );
  execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], { cwd: work, env, stdio: "inherit" });
  execFileSync(process.execPath, ["scripts/mmo-consumer.ts"], { cwd: work, env, stdio: "inherit" });
  const summary = { package: pkg.name, version: pkg.version, sha256: createHash("sha256").update(readFileSync(archive)).digest("hex"), consumer: "passed" };
  if (privateRun) {
    function run(name: string) {
      return JSON.parse(
        execFileSync(process.execPath, ["scripts/qualify-mmo-" + name + ".ts"], {
          cwd: work,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "inherit"],
          timeout: 1200000,
          env: { ...env, TYPEHELM_MMO_ROOT: realpathSync(TYPEHELM_MMO_ROOT!), TYPEHELM_MMO_BASELINE: realpathSync(TYPEHELM_MMO_BASELINE!) },
        }),
      );
    }
    const shadow = run("execution");
    assert.deepEqual(shadow.compiler, shadow.execution);
    assert.deepEqual([shadow.programs, shadow.execution.count, shadow.execution.rejected], [8, 4, 1]);
    const { lookupRoute, ...workloads } = run("workloads");
    assert.ok(lookupRoute?.recovered && lookupRoute.sends === 1 && lookupRoute.approvals === 1);
    const reference = read(join(root, "test/fixtures/adoption/mmo-workloads.json"));
    const comparison = checkPublicWorkloads(workloads, reference);
    console.log(JSON.stringify({ ...summary, comparison, shadow, workloads, lookupRoute }, null, 2));
  } else console.log(JSON.stringify(summary, null, 2));
} finally {
  rmSync(work, { recursive: true, force: true });
}
