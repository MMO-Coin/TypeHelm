import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import ts from "typescript";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

it("keeps the package private, side-effect free and independent of the CLI", () => {
  expect(manifest).toMatchObject({
    name: "@typehelm/history",
    private: true,
    type: "module",
    sideEffects: false,
    files: [
      "dist",
      "schemas/v1/manifest.json",
      "schemas/v1/checkpoint.json",
      "schemas/v1/manifest-index.json",
      "schemas/v1/manifest-page.json",
      "schemas/v1/archive-catalog.json",
      "schemas/v1/import-checkpoint.json",
      "schemas/v1/reconstruction-receipt.json",
    ],
  });
  expect(Object.keys(manifest.exports)).toEqual([".", "./coverage", "./recovery", "./reconstruction", "./node"]);
  expect(manifest.exports["./reconstruction"]).toEqual({ types: "./dist/reconstructionApi.d.ts", default: "./dist/reconstructionApi.js" });
  for (const key of ["dependencies", "peerDependencies", "optionalDependencies", "bundledDependencies", "bin"]) expect(manifest[key]).toBeUndefined();
  const cli = JSON.parse(readFileSync(new URL("../../package.json", root), "utf8"));
  for (const key of ["dependencies", "peerDependencies", "optionalDependencies"]) expect(Object.hasOwn(cli[key] ?? {}, manifest.name)).toBe(false);
  expect(Object.hasOwn(cli.exports, "./history")).toBe(false);
});

it("restricts all source imports, including types and re-exports, to package modules", () => {
  const src = new URL("src/", root);
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
  const allowed = new Set(files.map((name) => new URL(name.replaceAll("\\", "/").replace(/\.ts$/, ".js"), src).href));
  allowed.delete(new URL("adapters/filesystem.js", src).href);
  const imports = new Map<string, string[]>();
  for (const name of files) {
    const url = new URL(name.replaceAll("\\", "/"), src);
    const dependencies: string[] = [];
    imports.set(url.href.replace(/\.ts$/, ".js"), dependencies);
    const file = ts.createSourceFile(name, readFileSync(url, "utf8"), ts.ScriptTarget.Latest);
    function check(node: ts.Node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        const specifier = node.moduleSpecifier;
        if (name.replaceAll("\\", "/") === "adapters/filesystem.ts" && ts.isStringLiteral(specifier) && ["node:fs", "node:path"].includes(specifier.text))
          return;
        if (!ts.isStringLiteral(specifier) || !specifier.text.startsWith(".")) throw new Error("External import in " + name);
        const target = new URL(specifier.text, url).href;
        expect(allowed.has(target)).toBe(true);
        dependencies.push(target);
      }
      if (
        ts.isImportEqualsDeclaration(node) ||
        ts.isImportTypeNode(node) ||
        (ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")))
      ) {
        throw new Error("Unexpected module loading in " + name);
      }
      ts.forEachChild(node, check);
    }
    check(file);
  }
  const legacy = new Set(["index.js", "coverage.js", "recoveryApi.js", "adapters/filesystem.js"].map((name) => new URL(name, src).href));
  for (const module of legacy) {
    expect(module).not.toMatch(/\/(?:manifestDirectory|catalogDirectory|directoryReader|blockPages)\.js$/);
    expect(module).not.toMatch(
      /\/(?:reconstruction(?:Api|Types|Limits|Options|Store|Checkpoint|Receipt)?|comparison|discrepancies|receiptVerification|orderedFrames|portableManifest|manifestPages|pageDirectory|pageCache|positionResolver|archiveCatalog|bundle|archiveImport|importCheckpoint|coordinator|globalCoverage|partitionHeads)\.js$/,
    );
    for (const dependency of imports.get(module)!) legacy.add(dependency);
  }
});
