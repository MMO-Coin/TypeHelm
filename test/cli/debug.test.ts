import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, it, expect } from "vitest";
import { CompileError, generate } from "../../src/compiler/index.js";
import { debugLogs, formatFailures } from "../../src/tools/debug.js";
import { reports, showDiagnostics } from "../../src/tools/diagnostics.js";

const cli = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
const cwd = mkdtempSync(path.join(os.tmpdir(), "typehelm-debug-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));
const run = (args: string[], input = "") => spawnSync(process.execPath, [cli, ...args], { input, encoding: "utf8", cwd, timeout: 60000 });
const address = "11111111111111111111111111111111";
const inner = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const idl = {
  address,
  metadata: { description: "Built with TypeHelm" },
  errors: [{ code: 6000, name: "Unauthorized", msg: "Only the authority can change it" }],
};
const call = "Program " + address;
const logs = [
  call + " invoke [1]",
  "Program log: ts:counter.ts:12",
  "Program " + inner + " invoke [2]",
  "Program log: ts:inner.ts:4",
  "Program " + inner + " consumed 21 of 150 compute units",
  "Program " + inner + " failed: custom program error: 0x1770",
  call + " consumed 100 of 200 compute units",
  call + " failed: custom program error: 6000",
].join("\n");
const source = (expr: string) =>
  ['import {type Mut,type u64} from "typehelm";', "export interface Box { value: u64 }", "export function set(b: Mut<Box>): void {", "\t" + expr, "}"].join(
    "\r\n",
  );
const file = path.join(cwd, "buffer.ts");
function diagnose(text: string) {
  const files = new Map([[file, text]]);
  try {
    generate(file, { files });
  } catch (e) {
    if (e instanceof CompileError) return reports(e.diagnostics, files)[0];
    throw e;
  }
  throw new Error("Fixture unexpectedly compiled");
}

describe("compiler guidance", () => {
  it.each(["b.value += 42;", "b.value = 42;", "b.value = b.value + 42;", "b.value = 1n + 42;"])("offers a precise edit that compiles for %s", (expression) => {
    const text = source(expression);
    const { debug } = diagnose(text);
    expect(debug.code).toBe("TH1004");
    expect(debug.edit).toEqual({ line: 4, column: expression.indexOf("42") + 2, length: 2, replacement: "42n" });
    const lines = text.split("\r\n");
    const { line, column, length, replacement } = debug.edit!;
    lines[line - 1] = lines[line - 1].slice(0, column - 1) + replacement + lines[line - 1].slice(column - 1 + length);
    expect(() => generate(file, { files: new Map([[file, lines.join("\r\n")]]) })).not.toThrow();
  });
  it("does not guess at fractional amounts or unrelated literals", () => {
    for (const expr of ["b.value += 1.25;", "b.value += 2 * 3;", "b.value += 1e3;"]) {
      expect(diagnose(source(expr)).debug.edit).toBeUndefined();
    }
  });
  it("keeps import hints aligned with both module names", () => {
    for (const name of ["typehelm", "typesol"]) {
      const { debug } = diagnose(source("b.value = missing;").replace("missing", "u32(1n)").replace("typehelm", name));
      expect(debug.code).toBe("TH1002");
      expect(debug.suggestion).toContain('from "' + name + '"');
    }
  });
  it("suggests a spelling fix for just the identifier", () => {
    const result = diagnose(source("b.value = b.vlue;"));
    expect(result.debug.edit).toMatchObject({ replacement: "value", length: 4 });
  });
  it("shows unsaved lines instead of stale disk contents and never rewrites the file", () => {
    const old = "const staleOnDisk = true;";
    writeFileSync(file, old);
    const result = run(["check", "buffer.ts", "--debug", "--stdin"], source("b.value += 42;"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("[TH1004]");
    expect(result.stderr).toContain("3 | export function set");
    expect(result.stderr).toContain("4 |     b.value += 42;");
    expect(result.stderr).toContain("replace 42 with 42n");
    expect(result.stderr).not.toContain("staleOnDisk");
    expect(readFileSync(file, "utf8")).toBe(old);
  });
  it("uses imported editor buffers and preserves the old JSON schema unless requested", () => {
    const files = { "main.ts": 'import {set} from "./buffer"; export function main(): void {}', "buffer.ts": source("b.value += 7;") };
    const input = JSON.stringify({ files });
    const args = ["check", "--files", "main.ts", "--json"];
    const plain = run(args, input);
    const verbose = run([...args, "--debug"], input);
    expect(plain.status).toBe(1);
    expect(verbose.status).toBe(1);
    expect(verbose.stderr).toBe("");
    const basic = JSON.parse(plain.stdout);
    const extended = JSON.parse(verbose.stdout);
    expect(basic.diagnostics[0]).not.toHaveProperty("debug");
    expect(extended.diagnostics[0].file).toMatch(/buffer\.ts$/);
    expect(extended.diagnostics[0].debug.edit.replacement).toBe("7n");
    for (const d of extended.diagnostics) delete d.debug;
    expect(extended).toEqual(basic);
  });
  it("includes build settings on request and reports the same fix as check", () => {
    writeFileSync(path.join(cwd, "bad.ts"), source("b.value += 7;"));
    const built = run(["build", "bad.ts", "--debug", "--no-setup"]);
    expect(built.status).toBe(1);
    expect(built.stderr).toContain("SBPF v0 | native");
    expect(built.stderr).toContain("replace 7 with 7n");
    expect(built.stderr).not.toContain("Downloading");
  });
  it("keeps usage errors machine readable", () => {
    const bad = run(["check", "--json", "--deubg"]);
    expect(bad.status).toBe(2);
    expect(JSON.parse(bad.stdout)).toMatchObject({ ok: false, diagnostics: [] });
    expect(JSON.parse(bad.stdout).error).toContain("Did you mean --debug?");
    expect(run(["buidl"]).stderr).toContain('Did you mean "typehelm build"?');
  });
  it("escapes untrusted text and still prints a diagnostic when a source disappeared", () => {
    const d = { file: path.join(cwd, "gone.ts"), line: 1, column: 1, message: "bad\u001b[2J" };
    expect(showDiagnostics([d])).toContain("gone.ts:1:1");
    expect(showDiagnostics([d], new Map([[d.file, "\u001b[2J"]]))).not.toContain("\u001b");
  });
});

describe("offline log debugging", () => {
  it("keeps CPI errors, compute units and source markers within their own invocation", () => {
    const result = debugLogs(logs, idl);
    expect(result.invocations).toBe(2);
    expect(result.failures[0]).toMatchObject({ program: inner, depth: 2, line: 6, code: 6000, marker: "inner.ts:4", consumed: 21, budget: 150 });
    expect(result.failures[0].name).toBeUndefined();
    expect(result.failures[1]).toMatchObject({ program: address, depth: 1, line: 8, code: 6000, marker: "counter.ts:12", consumed: 100, name: "Unauthorized" });
    expect(debugLogs(logs, idl, address).failures).toEqual([result.failures[1]]);
  });
  it("decodes runtime codes only for a matching branded IDL and gives custom definitions priority", () => {
    const text = call + " failed: custom program error: 0x13ed";
    for (const brand of ["TypeSOL", "TypeHelm"]) {
      const failure = debugLogs(text, { address, metadata: { description: "Built with " + brand } }).failures[0];
      expect(failure.name).toBe("DivisionByZero");
      expect(failure.suggestion).toContain("denominator");
    }
    expect(debugLogs(text, { address }).failures[0].name).toBeUndefined();
    expect(debugLogs(text, { ...idl, errors: [{ code: 5101, name: "Custom" }] }).failures[0].name).toBe("Custom");
  });
  it("does not attribute previous markers to a new invocation or accept fake failure lines", () => {
    const text = [
      call + " invoke [1]",
      "Program log: ts:old.ts:2",
      call + " success",
      "Program log: " + call + " failed: fake",
      call + " invoke [1]",
      call + " failed: Computational budget exceeded",
    ].join("\n");
    const result = debugLogs(text);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].marker).toBeUndefined();
    expect(result.failures[0].suggestion).toContain("profile");
    expect(formatFailures(debugLogs("no logs"))).toContain("No matching");
  });
  it("rejects invalid IDLs and escapes terminal controls in messages", () => {
    expect(() => debugLogs(logs, { errors: [] })).toThrow(/address/);
    expect(() => debugLogs(logs, { address, errors: [...idl.errors, ...idl.errors] })).toThrow(/unique/);
    expect(formatFailures(debugLogs(logs, { address, errors: [{ code: 6000, name: "\u001b[2J" }] }))).not.toContain("\u001b");
  });
  it("accepts files and standard input without an RPC or wallet", () => {
    writeFileSync(path.join(cwd, "program.json"), JSON.stringify(idl));
    writeFileSync(path.join(cwd, "logs.txt"), logs);
    const text = run(["debug", "logs.txt", "--idl", "program.json"]);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("Unauthorized");
    const json = run(["debug", "-", "--json", "--program", address, "--idl", "program.json"], logs);
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(JSON.parse(JSON.stringify(debugLogs(logs, idl, address))));
    expect(run(["debug", "-"], "no logs").status).toBe(1);
    expect(run(["debug", "-", "--program", "bad"], logs).status).toBe(2);
  });
});
