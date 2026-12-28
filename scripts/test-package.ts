/** Test a trusted local TypeHelm archive in fresh npm projects on Linux or macOS. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { checkPackage, describeTarball, readTar } from "./release-check.ts";
import { applications } from "../dist/create.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
const input = process.argv[2];
if (!input || process.argv.length !== 3) throw new Error("Usage: pnpm test:package <local-cli.tgz>");
const archive = path.resolve(input);
const bytes = readFileSync(archive);
const manifest = readTar(gunzipSync(bytes)).find((f) => f.path === "package/package.json");
assert(manifest, "Missing package.json");
const text = manifest.data.toString("utf8");
const pkg = JSON.parse(text);
const { files, tarball } = describeTarball(bytes, path.basename(archive));
checkPackage(text, version, true, files);

const install = (cwd: string, ...args: string[]) => execFileSync("npm", [...args, "--no-audit", "--no-fund", "--ignore-scripts"], { cwd, stdio: "inherit" });
const run = (cwd: string, bin: string, ...args: string[]) => execFileSync(path.join(cwd, "node_modules/.bin", bin), args, { cwd, encoding: "utf8" }).trim();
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
  for (const bin of ["typehelm", "typesol"]) assert.equal(run(consumer, bin, "--version"), version);
  for (const name of ["counter", "vault", "escrow"]) {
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
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
