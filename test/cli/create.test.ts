import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { applications, projectOptions } from "../../src/create.js";
import { TEMPLATE_NAMES } from "../../src/templates.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const temp: string[] = [];
function dir() {
  const d = mkdtempSync(path.join(tmpdir(), "typehelm-create-"));
  temp.push(d);
  return d;
}
afterEach(() => {
  for (const d of temp.splice(0)) rmSync(d, { recursive: true, force: true });
});
function cli(cwd: string, args: string[], env = process.env) {
  return spawnSync(process.execPath, [path.join(root, "dist/bin.js"), ...args], { cwd, encoding: "utf8", env, timeout: 30000 });
}

function answer(folder: string, answers: string) {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120 });
  let text = "";
  output.on("data", (chunk) => (text += chunk));
  const result = projectOptions({}, [folder], input as unknown as typeof process.stdin, output as unknown as typeof process.stdout);
  input.end(answers);
  return result.then((options) => ({ options, text }));
}

describe("interactive project creation", () => {
  it("stops reading the console as soon as the final answer arrives", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120 });
    const options = projectOptions(
      { template: "vault", name: "vault", "no-install": true, "no-agent-files": true },
      [dir()],
      input as unknown as typeof process.stdin,
      output as unknown as typeof process.stdout,
    );
    input.write("yes\r");
    expect(input.isPaused()).toBe(true);
    expect((await options)?.name).toBe("vault");
  });

  it("the npm launcher uses the same wizard and compiler workspace as the CLI", () => {
    const cwd = dir();
    const launcher = path.join(root, "packages/create-typehelm");
    const manifest = JSON.parse(readFileSync(path.join(launcher, "package.json"), "utf8"));
    expect(manifest.name).toBe("create-typehelm");
    expect(manifest.dependencies["@typehelm/cli"]).toMatch(/^\d+\.\d+\.\d+$/);
    mkdirSync(path.join(cwd, "node_modules/@typehelm"), { recursive: true });
    symlinkSync(root, path.join(cwd, "node_modules/@typehelm/cli"), "junction");
    mkdirSync(path.join(cwd, "dist"));
    for (const file of ["package.json", "bin.js"]) copyFileSync(path.join(launcher, file), path.join(cwd, file));
    copyFileSync(path.join(root, "dist/create.js"), path.join(cwd, "dist/create.js"));
    const run = (args: string[]) => spawnSync(process.execPath, [manifest.bin[manifest.name], ...args], { cwd, encoding: "utf8" });
    expect(run(["--help"]).stdout).toContain("Usage: create-typehelm");
    expect(run(["demo", "--unknown"]).status).toBe(2);
    expect(run(["demo", "-y", "--no-install", "--template", "escrow"]).status).toBe(0);
    expect(existsSync(path.join(cwd, "demo/programs/demo.ts"))).toBe(true);
    expect(existsSync(path.join(cwd, "demo/tests/demo.test.ts"))).toBe(true);
  });

  it("accepts numbered choices and retries invalid input before confirming", async () => {
    const folder = path.join(dir(), "My app");
    const { options, text } = await answer(folder, "unknown\n2\nWrong name\n\ny\nmaybe\nn\n\n");
    expect(options).toEqual({ root: folder, template: "vault", name: "my_app", agentFiles: true, install: false });
    expect(text).toContain("Choose counter, vault or escrow");
    expect(text).toContain("Use snake_case");
    expect(text).toContain("Enter yes or no");
  });

  it("defaults to installing a counter without editor agent files", async () => {
    const folder = path.join(dir(), "007");
    const { options } = await answer(folder, "\n\n\n\n\n");
    expect(options).toEqual({ root: folder, template: "counter", name: "p_007", agentFiles: false, install: true });
  });

  it("can decline or interrupt before writing files", async () => {
    const folder = path.join(dir(), "cancel");
    expect((await answer(folder, "escrow\n\n\n\nn\n")).options).toBeNull();
    await expect(answer(folder, "vault\n")).rejects.toThrow("Cancelled");
    await expect(answer(folder, "\x03")).rejects.toThrow("Cancelled");
    expect(existsSync(folder)).toBe(false);
  });

  it("offers applications after the original three choices", async () => {
    const { options, text } = await answer(path.join(dir(), "locker"), "5\n\nn\nn\n\n");
    expect(options?.template).toBe("staking");
    for (const name of Object.keys(applications)) expect(text).toContain(name);
  });

  it.each(Object.keys(applications))("creates a complete %s app with a custom name", (name) => {
    const cwd = dir();
    const result = cli(cwd, ["create", "work", "--yes", "--no-install", "--template", name, "--name", "demo_app"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("npm run dev");
    const app = path.join(cwd, "work");
    const read = (f: string) => readFileSync(path.join(app, f), "utf8");
    expect(JSON.parse(read("package.json")).scripts.predev).toContain("typehelm build");
    expect(read("app/engine.ts")).toContain("../target/demo_app/demo_app.client.ts");
    expect(read("app/server.ts")).toContain('testProgram("demo_app"');
    expect(read("app/scenario.ts")).toContain("client.");
    expect(read("tests/demo_app.test.ts")).toContain("scenario(t, user.address)");
    expect(read("programs/demo_app.ts")).toContain('from "typehelm"');
    for (const f of ["app/main.js", "app/index.html", "app/style.css", "README.md"]) expect(read(f)).not.toMatch(/__[A-Z]+__/);
    expect(existsSync(path.join(app, ".mcp.json"))).toBe(false);
    expect(existsSync(path.join(app, "target"))).toBe(false);
  });

  it("checks the new app paths for conflicts before writing any files", () => {
    const cwd = dir();
    mkdirSync(path.join(cwd, "app"));
    writeFileSync(path.join(cwd, "app/main.js"), "keep");
    expect(cli(cwd, ["init", ".", "--template", "dao"]).status).toBe(1);
    expect(readFileSync(path.join(cwd, "app/main.js"), "utf8")).toBe("keep");
    expect(readdirSync(cwd)).toEqual(["app"]);
  });

  it.each(TEMPLATE_NAMES)("reuses the original %s starter, config and tests", (template) => {
    const cwd = dir();
    const args = ["--template", template, "--name", "starter"];
    const create = cli(cwd, ["create", "new app", "--yes", "--no-install", ...args]);
    expect(create.status, create.stderr).toBe(0);
    expect(create.stdout).toContain("npm install");
    expect(cli(cwd, ["init", "old", ...args]).status).toBe(0);
    const files = ["programs/starter.ts", "tests/starter.test.ts", "typehelm.json", "package.json", ".gitignore", ".vscode/settings.json"];
    for (const file of files) expect(readFileSync(path.join(cwd, "new app", file))).toEqual(readFileSync(path.join(cwd, "old", file)));
    expect(existsSync(path.join(cwd, "old/.mcp.json"))).toBe(true);
    expect(existsSync(path.join(cwd, "new app/.mcp.json"))).toBe(false);
  });

  it("supports automation with explicit opt-in to agent files", () => {
    const cwd = dir();
    const result = cli(cwd, ["create", "-y", "--no-install", "--agent-files"]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(path.join(cwd, "my-app/programs/my_app.ts"))).toBe(true);
    expect(existsSync(path.join(cwd, "my-app/.mcp.json"))).toBe(true);
  });

  it.each([
    ["create"],
    ["create", "a", "b", "-y"],
    ["create", "-y", "--name", "unsafe-name"],
    ["create", "-y", "--template", "toString"],
    ["create", "-y", "--no-install", "--install"],
    ["create", "-y", "--agent-files", "--no-agent-files"],
  ])("rejects invalid or unattended input (%#)", (...args) => {
    const cwd = dir();
    const result = cli(cwd, args);
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain("Usage: typehelm create");
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("refuses non-empty and linked targets before writing", () => {
    const cwd = dir();
    const outside = dir();
    symlinkSync(outside, path.join(cwd, "linked"), "junction");
    mkdirSync(path.join(cwd, "existing"));
    writeFileSync(path.join(cwd, "existing/.npmrc"), "ignore-scripts=false\n");
    for (const folder of ["linked", "existing"]) {
      const result = cli(cwd, ["create", folder, "-y", "--no-install"]);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("new or empty directory");
    }
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(path.join(cwd, "existing"))).toEqual([".npmrc"]);
  });

  it("runs a script-disabled install, then checks the program with the project's CLI", () => {
    const cwd = dir();
    const npm = path.join(cwd, "npm-cli.js");
    writeFileSync(
      npm,
      `
      const fs = require("node:fs");
      fs.writeFileSync("args.json", JSON.stringify(process.argv.slice(2)));
      fs.mkdirSync("node_modules/typehelm/dist", { recursive: true });
      fs.writeFileSync("node_modules/typehelm/dist/bin.js", 'console.log("ran " + process.argv[2])');
    `,
    );
    const result = cli(cwd, ["create", "demo", "-y"], { ...process.env, npm_execpath: npm });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(path.join(cwd, "demo/args.json"), "utf8"))).toEqual(
      expect.arrayContaining(["install", "--ignore-scripts", "--workspaces=false"]),
    );
    expect(result.stdout).toContain("ran check");
  });

  it("retains generated files and gives a retry command when npm fails", () => {
    const cwd = dir();
    const npm = path.join(cwd, "npm-cli.js");
    writeFileSync(npm, "process.exit(1)");
    const result = cli(cwd, ["create", "app", "-y"], { ...process.env, npm_execpath: npm });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Run npm install there to retry");
    expect(existsSync(path.join(cwd, "app/typehelm.json"))).toBe(true);
  });
});
