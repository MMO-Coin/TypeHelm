import { afterAll, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generate } from "../../src/compiler/index.js";
import { auditProgram } from "../../src/tools/audit.js";
import { fuzzIdl } from "../../src/tools/fuzz.js";
import { scaffold } from "../../src/workspace.js";

const dir = mkdtempSync(path.join(tmpdir(), "typehelm-review-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const cli = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
function run(cwd: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", cli, ...args, "--json"], { cwd, encoding: "utf8" });
  expect(result.stdout, result.stderr).toBeTruthy();
  return { status: result.status, ...JSON.parse(result.stdout) };
}

it("reports typed account policies with positions, fixes and optional strict exit codes", () => {
  const entry = path.join(dir, "policy.ts");
  writeFileSync(
    entry,
    `import { type AccountInfo, type Mut, type UncheckedProgram, type Signer, type Dup, type Signed, type SystemAccount } from "typesol";
type Destination = Mut<AccountInfo>;
export function update(target: Destination, program: UncheckedProgram): void {}
export function batch(payer: Dup<Mut<Signer>>, other: Mut<Signer>): void {}
export function verified(auth: Signed<AccountInfo>, dest: Mut<SystemAccount>): void {}`,
  );
  const report = run(dir, "audit", entry);
  expect(report, JSON.stringify(report)).toMatchObject({ status: 0, ok: true, reviewCount: 4 });
  const p = report.programs[0];
  expect(p.reviews.map((r: { rule: string }) => r.rule)).toEqual(["THS001", "THS002", "THS003", "THS004"]);
  expect(p.reviews[1]).toMatchObject({ line: 3, account: "target", hint: expect.stringContaining("owner") });
  expect(p.instructions[2]).toEqual({ name: "verified", signers: ["auth"], writable: ["dest"] });
  expect(run(dir, "audit", entry, "--strict")).toMatchObject({ status: 1, ok: false, reviewCount: 4 });
});

it("includes fallback and raw ABI review points", () => {
  const fallback = fileURLToPath(new URL("../fixtures/memo-groups.ts", import.meta.url));
  expect(auditProgram(generate(fallback).model).reviews.some((r) => r.rule === "THS005")).toBe(true);
  const raw = path.join(dir, "raw.ts");
  writeFileSync(raw, 'import { type u64 } from "typehelm"; const SBPF_V3_RAW = true; export function read(n:u64):u64{return n;}');
  expect(auditProgram(generate(raw).model).reviews[0].rule).toBe("THS006");
});

it("round trips nested IDL types with reproducible wide integers and an explicit coverage count", () => {
  const idl = {
    instructions: [
      {
        name: "run",
        discriminator: [8],
        args: [
          { name: "value", type: { defined: { name: "Entry" } } },
          { name: "owner", type: "pubkey" },
          { name: "parts", type: { array: ["u8", 3] } },
          { name: "opt", type: { option: "i128" } },
          { name: "items", type: { vec: "string" } },
          { name: "enabled", type: "bool" },
          { name: "price", type: "f64" },
          { name: "rate", type: "f32" },
          { name: "memo", type: "bytes" },
        ],
      },
      { name: "ping", discriminator: [], args: [] },
    ],
    types: [{ name: "Entry", type: { kind: "enum", variants: [{ name: "None" }, { name: "Some", fields: [{ name: "amount", type: "u128" }] }] } }],
  };
  const opts = { seed: 0, runs: 16 };
  const first = fuzzIdl(idl, opts);
  expect(first.cases).toBe(17);
  expect(fuzzIdl(idl, opts)).toEqual(first);
  expect(fuzzIdl(idl, { ...opts, seed: 1 }).sha256).not.toBe(first.sha256);
  expect(() => fuzzIdl({ instructions: [] }, opts)).toThrow("No IDL");
  expect(() => fuzzIdl({ instructions: [{ name: "large", discriminator: [], args: [{ name: "x", type: { array: ["u8", 4097] } }] }] }, opts)).toThrow(
    /large case 1 .*seed 0/,
  );
});

it("rejects invalid options and compile errors in machine readable mode", () => {
  const bad = path.join(dir, "bad.ts");
  writeFileSync(bad, "export function broken(");
  for (const cmd of ["audit", "fuzz"]) {
    expect(run(dir, cmd, bad)).toMatchObject({ status: 1, ok: false, diagnostics: expect.arrayContaining([expect.objectContaining({ line: 1 })]) });
    expect(run(dir, cmd, bad, "--unknown")).toMatchObject({ status: 2, ok: false });
  }
  for (const args of [["--runs", "0"], ["--runs", "257"], ["--seed", "4294967296"], ["--seed", "1.5"], ["--starter", "counter"], ["--property"]])
    expect(run(dir, "fuzz", bad, ...args)).toMatchObject({ status: 2, ok: false });
}, 120000);

it("keeps legacy workspaces working, isolates properties and catches a changed counter", () => {
  const root = path.join(dir, "legacy");
  scaffold(root, "demo", "counter");
  renameSync(path.join(root, "typehelm.json"), path.join(root, "typesol.json"));
  const { scripts } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  expect(scripts.fuzz).toContain("fuzz demo --starter counter");
  expect(scripts.audit).toBe("typehelm audit");
  expect(run(root, "audit", "--strict")).toMatchObject({ ok: true, reviewCount: 0 });
  const args = ["fuzz", "demo", "--seed", "42", "--runs", "3"];
  const property = path.join(root, "tests/demo.property.ts");
  writeFileSync(property, 'throw Error("property should not load");');
  expect(run(root, ...args)).toMatchObject({ ok: true, abi: { cases: 7 } });
  const starter = [...args, "--starter", "counter"];
  expect(run(root, ...starter)).toMatchObject({ status: 0, simulation: { starter: "counter", cases: 3 } });
  writeFileSync(
    property,
    `let initial;
  export async function property(t,{integer,run}){
    const value=integer(0n,2n**120n);
    initial ??= t.svm.getClock().slot;
    if(value<0n || value>2n**120n || t.svm.getClock().slot!==initial) throw Error("unexpected state");
    t.warp({slot:initial+5n});
    if(run===3) throw Error("sample mismatch");
  }`,
  );
  const result = run(root, ...args, "--property");
  expect(result).toMatchObject({ status: 1, error: expect.stringMatching(/case 3 .*seed 42.*sample mismatch/) });
  expect(run(root, ...args, "--property")).toEqual(result);
  const entry = path.join(root, "programs/demo.ts");
  writeFileSync(entry, readFileSync(entry, "utf8").replace("counter.count += by;", "counter.count += by + 1n;"));
  expect(run(root, ...starter)).toMatchObject({ status: 1, error: expect.stringMatching(/counter case 1 .*seed 42.*sum of increments/) });
}, 120000);
