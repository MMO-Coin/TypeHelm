import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, realpathSync, rmSync, symlinkSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const cli = path.join(root, "dist/bin.js");
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "typehelm-mcp-suite-")));
const tmp = () => mkdtempSync(path.join(base, "project-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const run = (cwd: string, args: string[], input = "") => spawnSync(process.execPath, [cli, "mcp", ...args], { cwd, input, encoding: "utf8", timeout: 150000 });
const call = (name: string, args: object = {}) => ({ method: "tools/call", params: { name, arguments: args } });
const list = { method: "tools/list" };
function send(cwd: string, requests: object[], flags = ["--project"]) {
  const r = run(cwd, flags, requests.map((req, i) => JSON.stringify({ jsonrpc: "2.0", id: i + 1, ...req })).join("\n") + "\n");
  expect(r.status, r.stderr).toBe(0);
  const replies = r.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(replies.map((x) => x.id)).toEqual(requests.map((_, i) => i + 1));
  for (const { result } of replies) if (result?.structuredContent) expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  return replies;
}
const trusted = ["--project", "--allow-tests"];
it("prints launch configurations for all three clients without granting tests by default", () => {
  const cwd = tmp();
  for (const client of ["claude", "cursor", "codex"]) {
    const out = run(cwd, ["--config", client, ...trusted]);
    expect(out.status, out.stderr).toBe(0);
    const args = client === "codex" ? JSON.parse(out.stdout.match(/^args = (.*)$/m)![1]) : JSON.parse(out.stdout).mcpServers.typehelm.args;
    expect(args).toEqual(["--no-install", "typehelm", "mcp", ...trusted]);
    const [tools] = send(cwd, [list], args.slice(3));
    expect(tools.result.tools.map((t: { name: string }) => t.name)).toContain("test");
  }
  expect(run(cwd, ["--allow-tests"]).status).not.toBe(0);
  expect(run(cwd, ["--config", "unknown"]).status).not.toBe(0);
  expect(existsSync(path.join(cwd, ".codex"))).toBe(false);
}, 60000);

it("keeps writes and test execution separately opt-in", () => {
  const cwd = tmp();
  expect(send(cwd, [call("generate", { program: "hello" })], [])[0].error.code).toBe(-32602);
  expect(existsSync(path.join(cwd, "typehelm.json"))).toBe(false);
  const [tools, test] = send(cwd, [list, call("test")]);
  expect(tools.result.tools.map((t: { name: string }) => t.name)).toEqual(["check", "idl", "docs", "rules", "project", "generate", "compile", "debug"]);
  expect(test.error.code).toBe(-32602);
});

it("generates a full app and adds programs without overwrites or parent workspace discovery", () => {
  const cwd = tmp(),
    child = path.join(cwd, "child");
  const [info, app, add, duplicate, invalid] = send(cwd, [
    call("project"),
    call("generate", { program: "points", template: "gaming-rewards" }),
    call("generate", { program: "bank", template: "vault" }),
    call("generate", { program: "bank" }),
    call("generate", { program: "../x" }),
  ]);
  expect(info.result.structuredContent.starters).toHaveLength(11);
  expect(app.result.structuredContent.files).toContain("app/server.ts");
  expect(add.result.structuredContent.files).toContain("tests/bank.test.ts");
  expect(duplicate.result.isError).toBe(true);
  expect(invalid.result.isError).toBe(true);
  expect(readFileSync(path.join(cwd, "programs/bank.ts"), "utf8")).toContain("Vault");
  mkdirSync(child);
  expect(send(child, [call("project")])[0].result.structuredContent.config).toBeNull();
});

it("supports TypeSOL imports and config when extending an existing workspace", () => {
  const cwd = tmp();
  send(cwd, [call("generate", { program: "first" })]);
  renameSync(path.join(cwd, "typehelm.json"), path.join(cwd, "typesol.json"));
  const [added, checked] = send(cwd, [call("generate", { program: "second" }), call("check", { file: "programs/second.ts" })]);
  expect(added.result.structuredContent.ok).toBe(true);
  expect(readFileSync(path.join(cwd, "programs/second.ts"), "utf8")).toContain('from "typesol"');
  expect(JSON.parse(checked.result.content[0].text).ok).toBe(true);
  expect(existsSync(path.join(cwd, "typehelm.json"))).toBe(false);
});

it("rejects linked outputs, path escapes, extra arguments and unknown programs", () => {
  const cwd = tmp();
  send(cwd, [call("generate", { program: "first" })]);
  const bad = send(
    cwd,
    [
      call("compile", { program: "constructor" }),
      call("check", { file: "../other.ts" }),
      call("test", { command: "anything" }),
      call("test", { program: "first" }),
      call("compile", { profile: "yes" }),
    ],
    trusted,
  );
  for (const r of bad) expect(r.result.isError).toBe(true);
  const outside = tmp();
  symlinkSync(outside, path.join(cwd, "target"), "junction");
  expect(send(cwd, [call("compile")])[0].result.isError).toBe(true);
  expect(existsSync(path.join(outside, "deploy"))).toBe(false);
});

it("offers structured fix suggestions on bad source and recovers on the same connection", () => {
  const cwd = tmp();
  const source = 'import {type Mut,type u64} from "typehelm";\nexport interface Box { value:u64 }\nexport function bump(b:Mut<Box>):void { b.value+=1; }';
  const [bad, good] = send(cwd, [call("check", { source, debug: true }), call("check", { source: source.replace("+=1;", "+=1n;") })]);
  expect(JSON.parse(bad.result.content[0].text).diagnostics[0]).toMatchObject({ file: "program.ts", debug: { code: "TH1004", edit: { replacement: "1n" } } });
  expect(JSON.parse(good.result.content[0].text).ok).toBe(true);
});

it("builds, tests and diagnoses an actual project over stdio, including negative results", () => {
  const cwd = tmp();
  send(cwd, [call("generate", { program: "points" })]);
  mkdirSync(path.join(cwd, "node_modules"));
  symlinkSync(root, path.join(cwd, "node_modules/typehelm"), "junction");
  for (const dep of ["@solana", "@solana-program", "litesvm", "vitest", "@types", "typescript"])
    symlinkSync(path.join(root, "node_modules", dep), path.join(cwd, "node_modules", dep), "junction");
  const [built, tested] = send(cwd, [call("compile", { program: "points", profile: true }), call("test", { program: "points" })], trusted);
  const build = built.result.structuredContent.builds[0];
  expect(build).toMatchObject({ program: "points", profile: true, binary: "target/points/points.so", client: "target/points/points.client.ts" });
  expect(build.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(tested.result.structuredContent).toMatchObject({ ok: true, passed: 1, failed: 0 });
  const source = 'import {type Mut,type u64} from "typehelm";\nexport interface Box { value:u64 }\nexport function bump(b:Mut<Box>):void { b.value+=1n; }';
  const [invalid, custom, load] = send(
    cwd,
    [
      call("generate", { program: "units", source: source.replace("1n", "1") }),
      call("generate", { program: "units", source }),
      call("test", { program: "units" }),
    ],
    trusted,
  );
  expect(invalid.result.structuredContent.diagnostics[0].debug.edit.replacement).toBe("1n");
  expect(custom.result.structuredContent.ok).toBe(true);
  expect(load.result.structuredContent).toMatchObject({ ok: true, passed: 1, failed: 0 });
  expect(readFileSync(path.join(cwd, "programs/units.ts"), "utf8")).toBe(source);
  const logs = [
    "Program " + build.address + " invoke [1]",
    "Program log: ts:points.ts:12",
    "Program " + build.address + " consumed 15 of 200 compute units",
    "Program " + build.address + " failed: custom program error: 0x1770",
  ].join("\n");
  writeFileSync(path.join(cwd, "tests/points.test.ts"), 'import {it,expect} from "vitest";it("wrong total",()=>expect(1).toBe(2));');
  const [debug, failed] = send(cwd, [call("debug", { logs, program: "points" }), call("test")], trusted);
  expect(debug.result.structuredContent.failures[0]).toMatchObject({ code: 6000, name: "Unauthorized", marker: "points.ts:12", consumed: 15 });
  expect(failed.result.isError).toBe(true);
  expect(failed.result.structuredContent.failures[0].tests[0].name).toContain("wrong total");
  writeFileSync(path.join(cwd, "programs/points.ts"), 'export function bad(): void { throw "bad"; }');
  const rejected = send(cwd, [call("compile")])[0].result;
  expect(rejected.isError).toBe(true);
  expect(rejected.structuredContent.diagnostics[0].debug.code).toMatch(/^TH/);
}, 150000);
