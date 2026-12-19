import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { generate } from "../../src/compiler/index.js";
import { buildIdl } from "../../src/compiler/idl.js";
import { scaffold } from "../../src/workspace.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dirs: string[] = [];
function project() {
  const dir = mkdtempSync(path.join(tmpdir(), "typehelm-compat-"));
  dirs.push(dir);
  return {
    dir,
    read: (name: string) => readFileSync(path.join(dir, name), "utf8"),
    run: (...args: string[]) => spawnSync(process.execPath, [path.join(root, "dist/bin.js"), ...args], { cwd: dir, encoding: "utf8" }),
  };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("creates a local TypeHelm project without a registry dependency on the fork", () => {
  const { run, read, dir } = project();
  expect(run("--help").stdout).toContain("TypeHelm by MMO");
  expect(run("init", ".", "--name", "shop", "--template", "escrow").status).toBe(0);
  const pkg = JSON.parse(read("package.json"));
  expect(pkg.scripts.build).toBe("typehelm build");
  expect(pkg.devDependencies.typehelm).toMatch(/^file:/);
  expect(path.resolve(dir, pkg.devDependencies.typehelm.slice(5))).toBe(path.resolve(root));
  expect(read("programs/shop.ts")).toContain('from "typehelm"');
  expect(read("tests/shop.test.ts")).toContain('from "typehelm/testing"');
  expect(read("typehelm.json")).toContain("programs/shop.ts");
  expect(run("check").status).toBe(0);
  const entry = path.join(dir, "programs/shop.ts");
  writeFileSync(entry, 'import { type u64 } from "typehelm"; export function checkAmount(n: u64): void { log("ok"); }');
  expect(run("check").stderr).toContain('import { log } from "typehelm"');
});

it.each(["counter", "vault", "escrow"] as const)("keeps the %s C output and IDL identical across import names", (name) => {
  const { dir, read } = project();
  scaffold(dir, name, name);
  const entry = path.join(dir, "programs", name + ".ts");
  const source = read("programs/" + name + ".ts");
  const current = generate(entry);
  writeFileSync(entry, source.replace('from "typehelm"', 'from "typesol"'));
  const legacy = generate(entry);
  const address = "11111111111111111111111111111112";
  expect(current.c).toBe(legacy.c);
  expect(buildIdl(current.model, address)).toEqual(buildIdl(legacy.model, address));
});

it("adds a program to a legacy workspace without changing its config name or imports", () => {
  const { dir, run, read } = project();
  const legacy = JSON.stringify({ programs: { existing: "existing.ts" } });
  writeFileSync(path.join(dir, "typesol.json"), legacy);
  writeFileSync(path.join(dir, "existing.ts"), 'import { type u64 } from "typesol"; export function checkAmount(n: u64): void {}');
  expect(run("init", ".", "--name", "app").status).toBe(1);
  expect(read("typesol.json")).toBe(legacy);
  expect(run("new", "second").stdout).toContain("updated typesol.json");
  expect(read("programs/second.ts")).toContain('from "typesol"');
  expect(read("tests/second.test.ts")).toContain('from "typesol/testing"');
  expect(existsSync(path.join(dir, "typehelm.json"))).toBe(false);
  expect(run("check").status).toBe(0);
  writeFileSync(path.join(dir, "typehelm.json"), legacy);
  expect(run("check").stderr).toContain("Found both typehelm.json and typesol.json");
});
