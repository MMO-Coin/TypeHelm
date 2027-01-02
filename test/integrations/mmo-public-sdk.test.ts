import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import ts from "typescript";
import { validateVaultExtensions } from "@typehelm/cli/compute";
import { publicModule } from "../../scripts/mmo-public.ts";
import { checkPublicWorkloads } from "../../scripts/mmo-workloads.ts";

const read = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8");

it("checks individual outcomes even when the total is unchanged", () => {
  const previous = JSON.parse(read("test/fixtures/adoption/mmo-workloads.json"));
  expect(checkPublicWorkloads(previous, previous)).toEqual({ sameInput: true, sameTrace: true });
  expect(() => checkPublicWorkloads({ ...previous, input: "a".repeat(64) }, previous)).toThrow(/snapshot/);
  expect(() => checkPublicWorkloads({ ...previous, traceDigest: "" }, previous)).toThrow(/trace/);
  const changed = structuredClone(previous);
  changed.matrix[0].completed.buy++;
  changed.matrix[0].completed.sell--;
  expect(() => checkPublicWorkloads(changed, previous)).toThrow(/per-action/);
});

it("keeps the adapter and qualification code on exported SDK paths for values and types", () => {
  const routes = JSON.parse(read("package.json")).exports;
  const sdk = new Set<string>();
  for (const file of [
    "mmo-adapter",
    "mmo-shadow",
    "mmo-public",
    "mmo-record",
    "mmo-consumer",
    "mmo-workloads",
    "qualify-mmo-execution",
    "qualify-mmo-workloads",
    "qualify-mmo",
  ]) {
    const source = read("scripts/" + file + ".ts");
    const specs = ts.preProcessFile(source, true, true).importedFiles.map((i) => i.fileName);
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) {
      if (spec.startsWith("@typehelm/cli/")) {
        expect(Object.hasOwn(routes, spec.replace("@typehelm/cli", ".")), spec).toBe(true);
        sdk.add(spec);
      } else expect(spec, file).toMatch(/^(node:|@solana\/kit$|litesvm$|\.\/(?:mmo-|qualify-mmo)[\w-]*\.ts$)/);
    }
    if (file === "mmo-adapter") {
      expect(specs.every((path) => path.startsWith("@typehelm/cli/") || path === "@solana/kit")).toBe(true);
      expect(source).not.toMatch(/\b(?:process|require|import\s*\()|\b(?:src|dist|test)\//);
    }
  }
  for (const name of ["execution", "execution/node", "testing", "transactions", "proofs", "compute"]) expect(sdk.has("@typehelm/cli/" + name)).toBe(true);
});

const landing = "const { planComputeBudget, estimatePriorityFee } = await import(\n  pathToFileURL(resolve(process.env.TYPEHELM_ROOT, 'dist/compute.js')))";
it("translates only reviewed fixture imports and rejects missing, duplicate or private accesses", () => {
  expect(publicModule("landing.mjs", landing, {})).toBe("const { planComputeBudget, estimatePriorityFee } = await import('@typehelm/cli/compute')");
  for (const source of [
    landing.replace("compute.js", "other.js"),
    landing + "\n" + landing,
    landing + "\nimport '@typehelm/cli/dist/testing.js'",
    landing + "\nimport '@typehelm/cli/src/internal.js'",
    landing + "\nvoid process.env.TYPEHELM_ROOT",
  ])
    expect(() => publicModule("landing.mjs", source, {})).toThrow();
});

it("preserves the compiler version guard and resolves peers from the consumer", () => {
  const source = [
    "const root = process.env.TYPEHELM_ROOT",
    "if (!root) throw Error('Set TYPEHELM_ROOT to the checkout')",
    "const require = createRequire(resolve(root, 'package.json'))",
    "const { programHarness } = await import(pathToFileURL(resolve(root, 'dist/testing.js')))",
    "assert.equal(load(resolve(root, 'package.json')).version, manifest.compiler)",
  ].join("\r\n");
  const result = publicModule("market.mjs", source, {});
  expect(result).toContain("assert.equal(sdkMetadata.version, manifest.compiler)");
  expect(result).toContain("createRequire(import.meta.url)");
  expect(result).toContain("@typehelm/cli/testing");
  expect(result).not.toMatch(/TYPEHELM_ROOT|dist\//);
});

it("exposes the original Token-2022 vault checks through compute", () => {
  const data = new DataView(new ArrayBuffer(178));
  data.setUint8(165, 2);
  data.setUint16(166, 2, true);
  data.setUint16(168, 8, true);
  expect(() => validateVaultExtensions(data, true)).not.toThrow();
  expect(() => validateVaultExtensions(data, false)).toThrow(/mismatch/);
  data.setUint16(166, 99, true);
  expect(() => validateVaultExtensions(data, true)).toThrow(/Unsupported/);
});
