/** Build and install a local candidate. No tagging, publishing or live sends. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { checkPackage, describeTarball, readTar } from "./release-check.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
let packageOnly = false,
  output: string | undefined,
  source: string | undefined;
while (args.length) {
  const option = args.shift();
  if (option === "--package-only" && !packageOnly) packageOnly = true;
  else if (option === "--output" && !output && args[0] && !args[0].startsWith("-")) output = resolve(args.shift()!);
  else if (option === "--mmo-root" && !source && args[0] && !args[0].startsWith("-")) source = resolve(args.shift()!);
  else throw Error("Expected [--package-only] [--output directory] [--mmo-root trusted-source]");
}
const env = { ...process.env, NO_DNA: "1", CI_REQUIRE_ALL: "twins,programs" };
const run = (...args: string[]) => execFileSync(process.execPath, args, { cwd: root, env, stdio: "inherit" });
if (!packageOnly) {
  execFileSync("npm", ["run", "build"], { cwd: root, env, stdio: "inherit" });
  for (const config of ["tsconfig.test.json", "examples/tsconfig.json", "test/browser/tsconfig.json"]) run("node_modules/typescript/bin/tsc", "-p", config);
}
run("scripts/llms.ts", "--check");
run("scripts/check-adoption-baseline.ts");
let recovery;
if (!packageOnly) {
  run(
    "node_modules/vitest/vitest.mjs",
    "run",
    "test/client",
    "test/cli/release-check.test.ts",
    "test/cli/adoption-benchmarks.test.ts",
    ...[
      "adoption-",
      "execution-",
      "mmo-",
      "production-sdk",
      "transaction-coordinator",
      "proof-",
      "keeper-",
      "wallet-",
      "protected-execution",
      "presigned-authorization",
      "authorization-approvals",
      "ownership-migration",
      "checkpoint-lifecycle",
      "rpc-disagreement",
      "operation-cross-client",
      "transaction-landing",
    ].map((s) => "test/integrations/" + s),
    "--maxWorkers=2",
  );
  recovery = JSON.parse(
    execFileSync(process.execPath, ["scripts/qualify-adoption-recovery.ts"], {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
  assert.equal(recovery.original, 10368);
  assert(recovery.expanded >= 50000);
  console.log("Verified recovery schedules", recovery.total);
}
const parent = output ?? join(root, "target");
mkdirSync(parent, { recursive: true });
const dir = mkdtempSync(join(parent, "adoption-"));
const pack = JSON.parse(
  execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", dir], { cwd: root, env, encoding: "utf8" }),
);
assert.equal(pack.length, 1);
const archive = join(dir, pack[0].filename);
const bytes = readFileSync(archive);
const { files, tarball } = describeTarball(bytes, pack[0].filename);
const manifest = readTar(gunzipSync(bytes)).find((f) => f.path === "package/package.json");
assert(manifest);
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
checkPackage(manifest.data.toString("utf8"), pkg.version, true, files);
assert.deepEqual(JSON.parse(manifest.data.toString("utf8")).exports, pkg.exports);
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const sha512 = createHash("sha512").update(bytes).digest("hex");
assert.equal(pack[0].integrity, tarball.integrity);
assert.equal(pack[0].entryCount, files.length);
for (const f of files) if (f.path.startsWith("dist/")) assert.equal(f.sha256, sha256(readFileSync(join(root, f.path))), "Changed build artifact " + f.path);
const result = execFileSync(process.execPath, ["scripts/test-package.ts", archive, ...(source ? ["--mmo-root", source] : [])], {
  cwd: root,
  env,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "inherit"],
  timeout: 1800000,
  maxBuffer: 16000000,
});
const lines = result.trim().split(/\r?\n/);
const installed = JSON.parse(lines.at(-1)!);
assert.equal(installed.kind, "installed-sdk");
assert.equal(installed.integrity, tarball.integrity);
assert.equal(Boolean(installed.native), Boolean(source));
assert.equal(sha256(readFileSync(archive)), sha256(bytes), "Archive changed during qualification");
const report = {
  schema: 1,
  package: pkg.name,
  version: pkg.version,
  mode: packageOnly ? "package-only" : "full",
  archive: pack[0].filename,
  sha256: sha256(bytes),
  sha512,
  files: files.length,
  recovery,
  installed,
};
writeFileSync(join(dir, "qualification.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
console.log(
  JSON.stringify(
    {
      directory: dir,
      sha256: report.sha256,
      sha512,
      entries: installed.entries,
      templates: installed.templates.length,
      examples: installed.examples,
      portable: installed.portable.length,
      native: installed.native?.cases.length ?? 0,
    },
    null,
    2,
  ),
);
