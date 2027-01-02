/** Test a trusted local TypeHelm archive in fresh npm projects on Linux or macOS. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { checkSurface, declarationSnapshot } from "./check-adoption-baseline.ts";
import { build as buildPrograms, replay, snapshot } from "./qualify-mmo.ts";
import { checkPackage, describeTarball, readTar } from "./release-check.ts";
import { applications } from "../dist/create.js";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const input = process.argv[2];
const mmoRoot = process.argv[3] === "--mmo-root" && process.argv[4] ? path.resolve(process.argv[4]) : undefined;
if (!input || process.argv.length !== (mmoRoot ? 5 : 3)) throw new Error("Usage: pnpm test:package <local-cli.tgz> [--mmo-root <trusted source>]");
const archive = path.resolve(input);
const bytes = readFileSync(archive);
const manifest = readTar(gunzipSync(bytes)).find((f) => f.path === "package/package.json");
assert(manifest, "Missing package.json");
const text = manifest.data.toString("utf8");
const pkg = JSON.parse(text);
const { files, tarball } = describeTarball(bytes, path.basename(archive));
checkPackage(text, version, true, files);

const install = (cwd: string, ...args: string[]) =>
  execFileSync("npm", [...args, "--include=dev", "--no-audit", "--no-fund", "--ignore-scripts"], { cwd, stdio: "inherit" });
function run(cwd: string, bin: string, ...args: string[]) {
  try {
    return execFileSync(path.join(cwd, "node_modules/.bin", bin), args, { cwd, encoding: "utf8" }).trim();
  } catch (error) {
    if (bin === "tsc" && error instanceof Error && "stdout" in error) console.error(String(error.stdout).slice(0, 2500));
    throw error;
  }
}
const read = (dir: string, file: string) => readFileSync(path.join(dir, file), "utf8");
const write = (dir: string, file: string, data: string) => writeFileSync(path.join(dir, file), data);

function exercise(dir: string, name: string, command: "typehelm" | "typesol") {
  const entry = JSON.parse(read(dir, "package-lock.json")).packages[`node_modules/${command}`];
  assert.equal(entry.name, pkg.name);
  assert.equal(entry.integrity, tarball.integrity, "Starter installed different compiler bytes");
  assert.equal(path.resolve(dir, entry.resolved.replace(/^file:/, "")), archive, "Starter did not install the local archive");
  assert.equal(run(dir, command, "--version"), version);
  run(dir, command, "check");
  for (const script of ["typecheck", "test"]) execFileSync("npm", ["run", script], { cwd: dir, stdio: "inherit" });
  const review = JSON.parse(run(dir, command, "audit", "--json"));
  assert.equal(review.ok, true);
  assert.equal(review.programs.length, 1);
  const args = ["--runs", "8", "--seed", "42", "--json"];
  const result = JSON.parse(
    command === "typehelm"
      ? execFileSync("npm", ["run", "--silent", "fuzz", "--", ...args], { cwd: dir, encoding: "utf8" })
      : run(dir, command, "fuzz", ...args),
  );
  assert.equal(result.ok, true);
  assert.ok(result.abi.cases > 0);
  if (command === "typehelm") {
    assert.equal(result.simulation.starter, name.replaceAll("_", "-"));
    assert.equal(result.simulation.cases, 8);
  }
  const out = path.join("target", name, name);
  const build = JSON.parse(read(dir, out + ".build.json"));
  assert.equal(build.compilerPackage, pkg.name);
  assert.equal(build.compiler, version);
  const idl = JSON.parse(read(dir, out + ".json"));
  assert.equal(idl.metadata.description, command === "typehelm" ? "Built with TypeHelm" : "Built with TypeSOL");
  return readFileSync(path.join(dir, out + ".so"));
}

const consumer = mkdtempSync(path.join(tmpdir(), "typehelm-consumer-"));
try {
  write(consumer, "package.json", JSON.stringify({ private: true, type: "module" }));
  install(consumer, "install", archive);
  const sdk = path.join(consumer, "node_modules/@typehelm/cli");
  const installed = JSON.parse(read(consumer, "package-lock.json")).packages["node_modules/@typehelm/cli"];
  assert.equal(installed.integrity, tarball.integrity);
  assert.deepEqual(JSON.parse(read(sdk, "package.json")), pkg);
  assert.equal(Object.keys(pkg.exports).length, 16);
  checkSurface("declarations", declarationSnapshot(pathToFileURL(sdk + path.sep), pkg.exports));
  for (const bin of ["typehelm", "typesol"]) assert.equal(run(consumer, bin, "--version"), version);
  // Resolve the public types and runtime outside the checkout, using only the installed archive.
  write(
    consumer,
    "transactions.ts",
    `
import { address } from "@solana/kit";
import { estimateTransactionSize, getTransactionLimits, clientTransactionOptions, type TransactionMessageRequest } from "@typehelm/cli/transactions";
const feePayer = address("So11111111111111111111111111111111111111112");
const instructions = [{ programAddress: address("11111111111111111111111111111111"), data: new Uint8Array(1200) }];
const request: TransactionMessageRequest = { version: 1, feePayer, instructions, computeUnitLimit: 50000, loadedAccountsDataSizeLimit: 65536 };
const v0 = estimateTransactionSize({ feePayer, instructions });
const v1 = estimateTransactionSize(request);
if (getTransactionLimits().version !== 0 || v0.fits || v0.maxWireBytes !== 1232 || !v1.fits || v1.maxWireBytes !== 4096)
  throw new Error("Unexpected transaction sizing");
if (clientTransactionOptions({ version: 1, expectedGenesisHash: feePayer }).version !== 1) throw new Error("Unexpected client version");
`,
  );
  run(consumer, "tsc", "--strict", "--skipLibCheck", "--module", "nodenext", "--target", "es2022", "transactions.ts");
  execFileSync(process.execPath, ["transactions.js"], { cwd: consumer });
  console.log("Transaction consumer passed for v0 and v1");
  // Prove ordinary transactions work before installing the optional proof peer.
  install(consumer, "install", "@noble/hashes@" + pkg.peerDependencies["@noble/hashes"], "litesvm@" + pkg.devDependencies.litesvm, "@types/node@24");
  assert.equal(JSON.parse(read(consumer, "package-lock.json")).packages["node_modules/@typehelm/cli"].integrity, tarball.integrity);
  // The root is a compiler-only DSL and deliberately throws when evaluated.
  write(
    consumer,
    "exports.mjs",
    `
import assert from "node:assert/strict";
for (const key of ${JSON.stringify(Object.keys(pkg.exports))}) {
  const id = "@typehelm/cli"+key.slice(1);
  assert(import.meta.resolve(id).startsWith(new URL("./node_modules/@typehelm/cli/",import.meta.url).href));
  if(key===".") await assert.rejects(import(id),/compiled to Solana SBF/);
  else if(key==="./package.json") assert.equal((await import(id,{with:{type:"json"}})).default.version,${JSON.stringify(version)});
  else await import(id);
}
for (const path of ["execution/sqlite","execution/node/sqlite-leases","execution/wallet/session","execution/authorization-reference","execution/bundle/journal","execution/migration/apply","transactions/instruction-policy"])
  await assert.rejects(import("@typehelm/cli/"+path),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
`,
  );
  execFileSync(process.execPath, ["exports.mjs"], { cwd: consumer, stdio: "inherit" });
  for (const target of ["execution-node-consumer", "execution-wallet-consumer", "adoption-consumer"]) {
    write(consumer, target + ".ts", read(root, "scripts/" + target + ".ts"));
    run(consumer, "tsc", "--strict", "--skipLibCheck", "--module", "nodenext", "--target", "es2022", "--types", "node", target + ".ts");
    execFileSync(process.execPath, [target + ".js"], { cwd: consumer, stdio: "inherit" });
  }
  // Vite sets NODE_ENV to production. Keep later starter installs and tests isolated.
  const previousMode = process.env.NODE_ENV;
  try {
    await build({
      root: consumer,
      configFile: false,
      logLevel: "error",
      plugins: [
        {
          name: "check-browser-boundary",
          enforce: "pre",
          resolveId(id) {
            if (id === "node:sqlite" || id === "sqlite" || id === "@typehelm/cli/execution/node") throw Error("Node-only import in wallet bundle");
          },
          moduleParsed(module) {
            if (/\/execution\/(node|sqlite)(\/|\.js$)/.test(module.id)) throw Error("Node-only module in wallet bundle");
          },
        },
      ],
      build: { write: false, rollupOptions: { input: path.join(consumer, "execution-wallet-consumer.js") } },
    });
  } finally {
    if (previousMode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousMode;
  }
  console.log("Verified 16 installed entries, private subpath isolation and browser bundle");
  write(consumer, "proof-consumer.ts", read(root, "scripts/proof-consumer.ts"));
  run(consumer, "tsc", "--strict", "--skipLibCheck", "--module", "nodenext", "--target", "es2022", "proof-consumer.ts");
  execFileSync(process.execPath, ["proof-consumer.js"], { cwd: consumer });
  write(consumer, "execution-consumer.ts", read(root, "scripts/execution-consumer.ts"));
  run(consumer, "tsc", "--strict", "--skipLibCheck", "--module", "nodenext", "--target", "es2022", "execution-consumer.ts");
  execFileSync(process.execPath, ["execution-consumer.js"], { cwd: consumer, stdio: "inherit" });
  const examples: string[] = [];
  for (const [page, heading, output = page] of [
    ["proof-architecture", "Check a payload offline"],
    ["proof-planning", "Review the selection"],
    ["proof-checkpoints", "Choose a lookup result"],
    ["client", "Prepare a proof claim"],
    ["client", "Run a reviewed proof", "client-execution"],
    ["execution-architecture", "Coordinate a proof"],
    ["execution-storage", "Open a browser journal"],
    ["execution-recovery", "Resume an operation"],
    ["execution-fees", "Set spending limits"],
    ["execution-operations", "Read a journal"],
    ["execution-migration", "Bind an operation"],
    ["adoption-migration", "Check a refund before review"],
    ["adoption-migration", "Open a reservation", "adoption-reservation"],
  ] as const) {
    const guide = read(consumer, `node_modules/@typehelm/cli/docs/${page}.md`).replaceAll("\r\n", "\n");
    const section = guide.split("## " + heading + "\n")[1]?.split("\n## ")[0];
    const example = section?.match(/```ts\n([\s\S]*?)\n```/)?.[1];
    assert(example, "Missing SDK example in " + page);
    write(consumer, output + ".ts", example);
    examples.push(output + ".ts");
  }
  run(consumer, "tsc", "--noEmit", "--strict", "--skipLibCheck", "--module", "nodenext", "--target", "es2022", ...examples);
  // All runner imports now resolve relative to the clean npm project, including the public MMO adapter.
  const scripts = [
    "mmo-adapter",
    "mmo-consumer",
    "mmo-public",
    "qualify-mmo",
    "mmo-cutover",
    "mmo-rehearsal-bank",
    "mmo-rehearsal",
    "qualify-mmo-adoption",
    "qualify-mmo-rollback",
  ].map((name) => "scripts/" + name + ".ts");
  for (const file of [...scripts, "test/fixtures/execution/mmo-layouts.json", "test/fixtures/adoption/migration-scenarios.json"]) {
    mkdirSync(path.dirname(path.join(consumer, file)), { recursive: true });
    write(consumer, file, read(root, file));
  }
  const flags = ["--noEmit", "--strict", "--skipLibCheck", "--module", "nodenext", "--target", "es2022", "--types", "node", "--allowImportingTsExtensions"];
  run(consumer, "tsc", ...flags, ...scripts);
  const legacyCompiler = process.env.TYPEHELM_MMO_TSC;
  if (legacyCompiler) {
    assert(path.isAbsolute(legacyCompiler));
    assert.equal(execFileSync(process.execPath, [legacyCompiler, "--version"], { encoding: "utf8" }).trim(), "Version 5.9.3");
    execFileSync(process.execPath, [legacyCompiler, ...flags, "adoption-consumer.ts", ...scripts, ...examples], { cwd: consumer, stdio: "inherit" });
  }
  execFileSync(process.execPath, ["scripts/mmo-consumer.ts"], { cwd: consumer, stdio: "inherit" });
  function rehearsal(lane: string, extra: string[] = []) {
    const cases = [];
    for (const [group, names] of [
      ["adoption", ["candidate", "adopted"]],
      ["rollback", ["partial", "accepted", "corrupt"]],
    ] as const) {
      const report = JSON.parse(
        execFileSync(process.execPath, ["scripts/qualify-mmo-" + group + ".ts", ...extra], { cwd: consumer, encoding: "utf8", timeout: 600000 }),
      );
      assert.equal(report.group, group);
      assert.deepEqual(
        report.results.map((r: { version: number; scenario: string }) => [r.version, r.scenario]),
        [0, 1].flatMap((v) => names.map((name) => [v, name])),
      );
      for (const item of report.results) {
        assert.equal(item.lane, lane);
        assert.equal(item.unresolved, 1);
        assert.equal(item.sends, item.scenario === "partial" ? 0 : 1);
        assert.equal(item.approvals, item.sends);
        assert.equal(item.economics, item.sends ? "matched" : "unchanged");
        cases.push(item);
      }
    }
    return cases;
  }
  const portable = rehearsal("portable");
  let native;
  if (mmoRoot) {
    const copy = path.join(consumer, "private-copy");
    const source = snapshot(mmoRoot, copy, true);
    assert.equal(snapshot(copy, undefined, true), source);
    const programs = buildPrograms(copy, sdk, version, undefined, true).size;
    assert.equal(programs, 9);
    const { tests, traces } = replay(copy, sdk, tmpdir());
    const ammVectors = traces["lite.mjs"].rows + traces["lite.mjs"].codeRange;
    assert(tests.length >= 320 && ammVectors >= 1018);
    native = { source, programs, tests: tests.length, ammVectors, cases: rehearsal("mmo-litesvm", ["--mmo-root", copy]) };
  }
  console.log("Installed MMO consumer, migration and rollback passed");
  console.log("Proof consumer passed for F1, F2, binary metadata and v0/v1 planning");
  const starters = ["counter", "vault", "escrow"];
  for (const name of starters) {
    const dir = path.join(consumer, name);
    run(consumer, "typehelm", "init", name, "--template", name, "--no-agent-files");
    const starter = JSON.parse(read(dir, "package.json"));
    if (!pkg.private) {
      // Before publication the alias cannot resolve on npm. Check it, then install this exact archive.
      assert.equal(starter.devDependencies.typehelm, `npm:${pkg.name}@${version}`);
    }
    starter.devDependencies.typehelm = `file:${archive}`;
    write(dir, "package.json", JSON.stringify(starter));
    install(dir, "install");
    const binary = exercise(dir, name, "typehelm");
    if (name === "counter") {
      install(dir, "ci");
      assert.deepEqual(exercise(dir, name, "typehelm"), binary, "npm ci changed the binary");
    }

    // Reuse only the recorded public address. No build cache, keypair or installed modules cross projects.
    const legacy = path.join(consumer, name + "-legacy");
    for (const sub of ["programs", "tests"]) mkdirSync(path.join(legacy, sub), { recursive: true });
    write(legacy, "typesol.json", read(dir, "typehelm.json"));
    for (const file of ["tsconfig.json", "programs/tsconfig.json", `programs/${name}.ts`, `tests/${name}.test.ts`])
      write(legacy, file, read(dir, file).replaceAll('"typehelm', '"typesol'));
    delete starter.devDependencies.typehelm;
    starter.devDependencies.typesol = `file:${archive}`;
    for (const script of Object.keys(starter.scripts)) starter.scripts[script] = starter.scripts[script].replace(/^typehelm /, "typesol ");
    write(legacy, "package.json", JSON.stringify(starter));
    install(legacy, "install");
    assert.deepEqual(exercise(legacy, name, "typesol"), binary, `${name}: import names changed the binary`);
    if (process.env.TYPEHELM_V3_LLVM) {
      const v3 = (cwd: string, bin: string) => {
        run(cwd, bin, "build", "--sbpf", "v3", "--toolchain-strict");
        const file = path.join("target", name, name + ".so");
        const elf = readFileSync(path.join(cwd, file));
        assert.equal(elf.readUInt32LE(48), 3);
        assert.match(run(cwd, bin, "verify", name, file), /sbpf v3/);
        return elf;
      };
      assert.deepEqual(v3(dir, "typehelm"), v3(legacy, "typesol"), name + ": v3 binaries differ");
    }
    console.log(`${name}: TypeHelm and legacy TypeSOL projects built identical binaries`);
  }
  for (const template of Object.keys(applications)) {
    const name = template.replaceAll("-", "_");
    const dir = path.join(consumer, template);
    run(consumer, "typehelm", "create", template, "--template", template, "--yes", "--no-install");
    const starter = JSON.parse(read(dir, "package.json"));
    if (!pkg.private) assert.equal(starter.devDependencies.typehelm, `npm:${pkg.name}@${version}`);
    starter.devDependencies.typehelm = `file:${archive}`;
    write(dir, "package.json", JSON.stringify(starter));
    install(dir, "install");
    exercise(dir, name, "typehelm");
    run(dir, "tsc", "-p", "programs/tsconfig.json");
    console.log(`${template}: built and tested the generated application`);
  }
  console.log(`Verified ${pkg.name}@${version} (${tarball.integrity})`);
  const templates = [...starters, ...Object.keys(applications)];
  assert.equal(new Set(templates).size, 11);
  console.log(
    JSON.stringify({
      kind: "installed-sdk",
      integrity: tarball.integrity,
      entries: Object.keys(pkg.exports).length,
      examples: examples.length,
      templates,
      portable,
      native,
      typescript59: !!legacyCompiler,
    }),
  );
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
