/** Read-only P1.13 compatibility check. Run after the TypeScript build. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import * as proofs from "@typehelm/cli/proofs";
import * as transactions from "@typehelm/cli/transactions";

const root = new URL("../", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, root));
const sdk = { proofs, transactions };
interface Surface {
  functions: string[];
  constants: string[];
  types: string[];
}
export const baseline: {
  schema: number;
  sha256: Record<string, string>;
  entrypoints: Record<string, string | { types: string; default: string }>;
  sdk: Record<keyof typeof sdk, Surface>;
  wire: { v0: Record<string, number>; v1: Record<string, number> };
  payload: { depth: number; metadataBytes: number; F1: number; F2: number; checkpoint: number };
} = JSON.parse(read("test/fixtures/execution/baseline.json").toString());

export function checkFrozenFiles(load: (path: string) => Uint8Array = read) {
  assert.equal(baseline.schema, 1, "Unexpected execution baseline schema");
  const required = [
    ...["v0", "v1", "proof-f1", "proof-f2", "proof-metadata"].map((name) => "test/fixtures/transactions/" + name + ".json"),
    "test/golden/counter.client.ts",
    "test/golden/ledgerbook.client.ts",
  ];
  for (const path of required) {
    const digest = createHash("sha256").update(load(path)).digest("hex");
    assert.equal(digest, baseline.sha256[path], "Frozen bytes changed or missing from baseline: " + path);
  }
}

export function checkEntrypoints(entries: Record<string, unknown>) {
  for (const [path, entry] of Object.entries(baseline.entrypoints)) {
    assert.deepEqual(entries[path], entry, "Changed package export: " + path);
    for (const file of typeof entry === "string" ? [entry] : [entry.types, entry.default]) {
      assert(read(file).length > 0, "Empty export target: " + file);
    }
  }
}

function checkSdk() {
  const names = ["transactions", "proofs"] as const;
  const entry = (name: string) => fileURLToPath(new URL("dist/" + name + ".d.ts", root));
  // Resolve re-exports (including export type *) without taking a dependency on declaration formatting.
  const program = ts.createProgram(names.map(entry), { module: ts.ModuleKind.NodeNext, noLib: true, types: [] });
  const checker = program.getTypeChecker();
  for (const name of names) {
    const api: Record<string, unknown> = sdk[name];
    const expected = baseline.sdk[name];
    const source = program.getSourceFile(entry(name));
    const module = source && checker.getSymbolAtLocation(source);
    assert(module, "Missing declaration entry for " + name);
    const symbols = new Map(checker.getExportsOfModule(module).map((s) => [s.name, s]));
    for (const member of [...expected.functions, ...expected.constants, ...expected.types]) {
      const label = "@typehelm/cli/" + name + " export " + member;
      const symbol = symbols.get(member);
      assert(symbol, "Missing declaration: " + label);
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      assert(target.declarations?.length, "Unresolved declaration: " + label);
      if (expected.types.includes(member)) {
        assert(target.flags & ts.SymbolFlags.Type, "Expected public type: " + label);
      } else {
        assert(Object.hasOwn(api, member) && api[member] !== undefined, "Missing runtime value: " + label);
        if (expected.functions.includes(member)) assert.equal(typeof api[member], "function", label);
      }
    }
  }
}

export function checkExecutionBaseline() {
  // A shortened inventory must not turn lost coverage into a green check.
  assert.equal(Object.keys(baseline.entrypoints).length, 13);
  for (const [name, runtime, types] of [
    ["transactions", 16, 42],
    ["proofs", 40, 43],
  ] as const) {
    const surface = baseline.sdk[name];
    assert.equal(new Set([...surface.functions, ...surface.constants]).size, runtime, name + " runtime inventory");
    assert.equal(new Set(surface.types).size, types, name + " type inventory");
  }
  assert.equal(Object.keys(baseline.wire.v0).length, 3);
  assert.equal(Object.keys(baseline.wire.v1).length, 7);
  checkFrozenFiles();
  const pkg = JSON.parse(read("package.json").toString());
  assert.equal(pkg.name, "@typehelm/cli");
  checkEntrypoints(pkg.exports);
  checkSdk();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkExecutionBaseline();
  console.log("Execution baseline passed. Frozen bytes, package entry points and public transaction and proof SDK exports match.");
}
