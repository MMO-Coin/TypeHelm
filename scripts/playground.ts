/** Build the portable browser demo, or run one example in a disposable local project. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strToU8, zipSync } from "fflate";
import ts from "typescript";
import { CompileError, COMPILER_VERSION } from "../dist/compiler/index.js";
import { testProgram } from "../dist/testing.js";
import { scaffold } from "../dist/workspace.js";
import { exercise } from "../playground/scenario.ts";

const read = (file: string) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const examples = { counter: [5, 1, 25], reward: [100, 50, 250] };
type Name = keyof typeof examples;
// Keep downloads installable while the checkout is ahead of npm.
const published = "0.61.0";

export function validate(name: string, source: string): asserts name is Name {
  if (typeof name !== "string" || !Object.hasOwn(examples, name) || typeof source !== "string" || !source.trim() || source.length > 12000)
    throw Error("Choose a demo and enter up to 12,000 characters.");
  const file = ts.createSourceFile("program.ts", source, ts.ScriptTarget.ES2022, true);
  const reject = () => {
    throw Error('Use a single file with imports from "typehelm".');
  };
  if (file.referencedFiles.length || file.libReferenceDirectives.length || file.typeReferenceDirectives.length) reject();
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (!ts.isStringLiteral(spec) || spec.text !== "typehelm") reject();
    }
    if (
      (ts.isExportDeclaration(node) && node.moduleSpecifier) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isImportTypeNode(node) ||
      (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
    )
      reject();
    ts.forEachChild(node, visit);
  }
  visit(file);
}

// Only copy the files needed by the starter. No target, keys, local paths or agent settings.
function project(dir: string, name: Name, source: string) {
  scaffold(dir, name, "counter", { agentFiles: false });
  writeFileSync(path.join(dir, "programs", name + ".ts"), source);
  const files: Record<string, string> = {};
  for (const file of [".gitignore", "tsconfig.json", "programs/tsconfig.json", "typehelm.json", "programs/" + name + ".ts"])
    files[file] = read(path.join(dir, file));
  const pkg = JSON.parse(read(path.join(dir, "package.json")));
  pkg.devDependencies.typehelm = "npm:@typehelm/cli@" + published;
  // The demos use owner/state and fixed amounts. Their LiteSVM checks live in tests/scenario.ts.
  pkg.scripts.fuzz = "typehelm fuzz " + name;
  files["package.json"] = JSON.stringify(pkg, null, 2) + "\n";
  files["tests/scenario.ts"] = read("playground/scenario.ts").replace('"../dist/testing.js"', '"typehelm/testing"');
  files["tests/" + name + ".test.ts"] = [
    'import { test } from "vitest";',
    'import { testProgram } from "typehelm/testing";',
    'import { exercise } from "./scenario.js";',
    "",
    'test("checks the owner and account changes", async () => {',
    '  await exercise(await testProgram("' + name + '", import.meta.url), "' + name + '");',
    "});",
    "",
  ].join("\n");
  files["README.md"] =
    "# TypeHelm playground\n\nUse Node.js 22.12+, Agave 3.1.10 and platform-tools v1.52. Run npm install, npm run typecheck and npm test.\nThe example runs locally in LiteSVM. It uses the published CLI " +
    published +
    ". Run npm run fuzz to check instruction encoding and npm test to verify account changes.\n";
  // The demo uses a fixed address for reproducible IDLs. Downloads get their own on first build.
  const config = JSON.parse(files["typehelm.json"]);
  config.programs[name].address = "11111111111111111111111111111112";
  writeFileSync(path.join(dir, "typehelm.json"), JSON.stringify(config));
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([key, text]) => [key, strToU8(text)])), { mtime: new Date(2000, 0, 1) })).toString(
    "base64",
  );
}

export async function runDemo(dir: string, name: string, source: string) {
  validate(name, source);
  const zip = project(dir, name, source);
  try {
    const t = await testProgram(name, dir);
    const { before, after } = await exercise(t, name);
    return { source, before, after, idl: t.idl, zip };
  } catch (error) {
    if (error instanceof CompileError)
      return { source, error: error.diagnostics.map(({ line, column, message }) => line + ":" + column + "  " + message).join("\n") };
    return { source, error: "The scenario failed. Check the account fields, owner checks, instruction names and reward rules." };
  }
}

export async function recordings() {
  const demos: Record<string, Awaited<ReturnType<typeof runDemo>>[]> = {};
  for (const [name, values] of Object.entries(examples)) {
    const template = read("playground/" + name + ".ts");
    const runs = (demos[name] = [] as Awaited<ReturnType<typeof runDemo>>[]);
    for (const literal of [...values.map((n) => n + "n"), String(values[0])]) {
      const dir = mkdtempSync(path.join(tmpdir(), "typehelm-demo-"));
      try {
        const result = await runDemo(dir, name, template.replace("+= " + values[0] + "n;", "+= " + literal + ";"));
        if (literal.endsWith("n")) {
          assert(result.after, result.error ?? "Missing account");
          assert.equal(result.after.count ?? result.after.xp, literal.slice(0, -1));
        } else assert.match(result.error ?? "", /bigint|number|integer|u64/i);
        runs.push(result);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  return "const playground = " + JSON.stringify({ version: COMPILER_VERSION, published, demos }, null, 2).replaceAll("<", "\\u003c") + ";\n";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--worker") {
    const { name, source } = JSON.parse(readFileSync(0, "utf8"));
    process.stdout.write(JSON.stringify(await runDemo(process.argv[3], name, source)));
  } else {
    const file = "playground/runs.js";
    const data = await recordings();
    if (process.argv[2] === "--write") writeFileSync(file, data);
    else if (read(file) !== data) throw Error("Refresh the recorded browser examples with pnpm playground:build");
    console.log("Verified both LiteSVM examples, six projects and two diagnostics");
  }
}
