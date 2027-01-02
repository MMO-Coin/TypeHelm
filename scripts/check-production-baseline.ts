/** Read-only compatibility check against the P2.14 package. Run after building dist. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { getAddressDecoder } from "@solana/kit";
import * as execution from "@typehelm/cli/execution";
import { computeProofRoot, hashF1Leaf } from "@typehelm/cli/proofs";
import { checkExecutionBaseline } from "./check-execution-baseline.ts";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root));
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const directory = "test/fixtures/production/";
const baselineHash = "cca9fca0c429102c414c284514b6727fe7e09ce06b35bd6f8e6328c77bf770e7";
const baselineBytes = read(directory + "baseline.json");
assert.equal(sha256(baselineBytes), baselineHash, "P2.14 baseline inventory changed");
const baseline: {
  name: string;
  engines: object;
  dependencies: object;
  peerDependencies: object;
  peerDependenciesMeta: object;
  entrypoints: Record<string, string | { types: string; default: string }>;
  sha256: Record<string, string>;
} = JSON.parse(baselineBytes.toString());

export function checkProductionFiles(load: (path: string) => Uint8Array = read) {
  for (const [path, hash] of Object.entries(baseline.sha256)) {
    assert.equal(sha256(load(path)), hash, "P2.14 fixture changed: " + path);
  }
}

export function checkProductionPackage(pkg: Record<string, unknown>) {
  for (const key of ["name", "engines", "dependencies", "peerDependencies", "peerDependenciesMeta"] as const)
    assert.deepEqual(pkg[key], baseline[key], "Changed production package field: " + key);
  for (const key of ["optionalDependencies", "bundledDependencies", "bundleDependencies"])
    assert(!Object.hasOwn(pkg, key), "Unexpected production package field: " + key);
  const entries = pkg.exports as Record<string, unknown>;
  for (const [path, target] of Object.entries(baseline.entrypoints)) {
    assert.deepEqual(entries?.[path], target, "Changed package export: " + path);
    for (const file of typeof target === "string" ? [target] : [target.types, target.default]) assert(read(file).length, "Empty package target: " + file);
  }
}

const api: {
  runtime: Record<string, string>;
  declarations: Record<string, Record<string, string>>;
} = JSON.parse(read(directory + "execution-api.json").toString());

export function checkExecutionRuntime(values: Record<string, unknown>) {
  for (const [name, kind] of Object.entries(api.runtime)) {
    assert(Object.hasOwn(values, name) && values[name] !== null && typeof values[name] === kind, "Changed execution export: " + name);
  }
  assert.deepEqual(values.defaultRetention, { successMs: 2592000000, failureMs: 604800000, maxSettled: 1000 });
}

// Compare individual emitted declarations, including overloads and type-only re-exports.
// The printer removes comments and normalizes line endings. New names can be added independently.
export function checkProductionDeclarations(dist = new URL("dist/", root)) {
  const file = (name: string) => fileURLToPath(new URL(name + ".d.ts", dist));
  const program = ts.createProgram(Object.keys(api.declarations).map(file), { module: ts.ModuleKind.NodeNext, noLib: true, types: [] });
  const checker = program.getTypeChecker();
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  for (const [name, expected] of Object.entries(api.declarations)) {
    const source = program.getSourceFile(file(name));
    const module = source && checker.getSymbolAtLocation(source);
    assert(module, "Missing module: " + name);
    const symbols = new Map(checker.getExportsOfModule(module).map((s) => [s.name, s]));
    for (const [member, hash] of Object.entries(expected)) {
      const label = name + "/" + member;
      const symbol = symbols.get(member);
      assert(symbol, "Missing declaration: " + label);
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      assert(target.declarations?.length, "Unresolved declaration: " + label);
      const signature = target.declarations.map((d) => printer.printNode(ts.EmitHint.Unspecified, d, d.getSourceFile())).join("\n");
      assert.equal(sha256(signature), hash, "Changed declaration: " + label);
    }
  }
}

export const journalSamples: readonly {
  label: string;
  executionId: execution.ExecutionId;
  version: 0 | 1;
  status: execution.ExecutionStatus;
  revision: number;
  action: execution.RestartAction;
  raw: string;
}[] = JSON.parse(read(directory + "journal-v1.json").toString());

// Reconstruct the synthetic P2.14 input separately from the stored output.
// A row with a valid checksum alone cannot detect a changed identity algorithm.
const bytes = (n: number) => new Uint8Array(32).fill(n);
const key = (n: number) => getAddressDecoder().decode(bytes(n));
function sampleIntent(label: string): execution.ExecutionIntent {
  const authority = key(1);
  const programAddress = key(100);
  const common = {
    operationId: "p2.14:" + label,
    genesisHash: key(99),
    feePayer: key(2),
    policy: {
      version: 1,
      maxPriorityFeeLamports: 500n,
      maxTotalFeeLamports: 90000n,
      maxRentLamports: 90000n,
      maxTipLamports: 0n,
      maxTransactions: 8,
      maxAttempts: 3,
    },
  };
  if (label === "proof-write") {
    const proof = { network: bytes(4), market: bytes(5), checkpoint: bytes(6), metadata: bytes(109), siblings: [bytes(7)] };
    const root = computeProofRoot(hashF1Leaf(authority, proof), proof.siblings);
    return {
      ...common,
      kind: "claim",
      beneficiary: authority,
      sessionNonce: 42n,
      claim: { programAddress, authority, verifier: "f1", proof, root, claimed: false },
    };
  }
  return { ...common, kind: "transaction", beneficiary: key(3), authority, programAddress, instructions: [{ programAddress, data: Uint8Array.of(5, 8) }] };
}

export async function checkProductionJournal() {
  const storage = execution.createMemoryStorage();
  for (const row of journalSamples) assert(await storage.compareAndSwap(row.executionId, null, row.raw), "Duplicate journal sample");
  const journal = execution.createExecutionJournal(storage);
  try {
    for (const row of journalSamples) {
      const recovered = await journal.recover(row.executionId);
      assert(recovered, row.label);
      const { state } = recovered.entry;
      assert.equal(await execution.deriveExecutionId(sampleIntent(row.label)), row.executionId, "Changed P2.14 identity: " + row.label);
      assert.deepEqual(
        [state.executionId, state.version, state.status, state.revision, recovered.action],
        [row.executionId, row.version, row.status, row.revision, row.action],
        "Incompatible restart: " + row.label,
      );
    }
    // Force quota pressure on a disposable store. Only eligible terminal rows can disappear.
    await journal.prune({ successMs: 0, failureMs: 0, maxSettled: 0 });
    for (const row of journalSamples) {
      const settled = ["blocked", "cancelled", "expired", "failed", "finalized"].includes(row.status);
      assert.equal(await storage.read(row.executionId), settled ? null : row.raw, "Changed retention: " + row.label);
    }
  } finally {
    journal.close();
  }
}

export async function checkProductionBaseline() {
  checkProductionFiles();
  checkExecutionBaseline();
  checkProductionPackage(JSON.parse(read("package.json").toString()));
  checkExecutionRuntime(execution);
  checkProductionDeclarations();
  await checkProductionJournal();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await checkProductionBaseline();
  console.log("P2.14 compatibility passed. Checked frozen bytes, 14 entry points, production dependencies, execution declarations and journal recovery.");
}
