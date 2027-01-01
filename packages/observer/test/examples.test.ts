import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { encodeCoverageManifest, verifyManifestPin } from "@typehelm/history/reconstruction";

const root = fileURLToPath(new URL("../", import.meta.url));
const guide = readFileSync(join(root, "../../docs/historical-verification.md"), "utf8");

it("resolves workspace references in the shipped guide and private package documentation", () => {
  const prefix = "https://github.com/MMO-Coin/TypeHelm/blob/main/";
  const broken: string[] = [];
  for (const name of [
    "../../docs/historical-verification.md",
    "../../docs/historical-coverage.md",
    "../../docs/historical-reconstruction.md",
    "../../docs/historical-formats.md",
    "../history/README.md",
    "../history/P0-AUDIT.md",
    "../history/P1-AUDIT.md",
    "../history/P2-AUDIT.md",
    "../history/P3-AUDIT.md",
    "../../docs/historical-scale.md",
    "../../docs/historical-storage.md",
    "../../docs/historical-interoperability.md",
    "../../tools/history-lab/README.md",
    "../../tools/history-conformance/README.md",
    "../history/BENCHMARKS.md",
    "README.md",
  ]) {
    const file = join(root, name);
    for (const [, link] of readFileSync(file, "utf8").matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = link!.split("#")[0]!;
      if (!target || (target.includes("://") && !target.startsWith(prefix))) continue;
      const path = target.startsWith(prefix) ? join(root, "../..", target.slice(prefix.length)) : resolve(dirname(file), target);
      if (!existsSync(path)) broken.push(name + " -> " + target);
    }
  }
  expect(broken).toEqual([]);
});

it("runs both reconstruction examples and preserves an existing receipt on retry", async () => {
  const work = mkdtempSync(join(tmpdir(), "typehelm-p2-examples-"));
  const output = join(work, "offline results");
  function run(name: string, ...args: string[]) {
    return spawnSync(process.execPath, ["--experimental-strip-types", join(root, "examples", name + ".ts"), ...args], {
      cwd: work,
      encoding: "utf8",
      timeout: 30000,
    });
  }
  try {
    const offline = run("reconstruction", output);
    expect(offline.status, offline.stderr).toBe(0);
    expect(JSON.parse(offline.stdout)).toMatchObject({
      pausedAt: "2",
      archiveIntegrity: "matched",
      readyRecords: "0",
      finding: "incomplete",
      receipt: "matched",
    });
    const receipt = readFileSync(join(output, "offline.json"));
    const { decodeReconstructionReceipt } = await import("@typehelm/history/reconstruction");
    expect((await decodeReconstructionReceipt(receipt)).summary).toMatchObject({ status: "incomplete", readyRecords: 0n, retrievedRecords: 3n });
    expect(run("reconstruction", output).status).toBe(1);
    expect(readFileSync(join(output, "offline.json"))).toEqual(receipt);
    const comparison = run("comparison");
    expect(comparison.status, comparison.stderr).toBe(0);
    expect(JSON.parse(comparison.stdout)).toMatchObject({
      agreement: "matched",
      localReplay: "verified",
      conflict: "evidence-conflict",
      rootsMatch: true,
      position: "1",
      reasons: expect.arrayContaining(["disputed"]),
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

it("typechecks every history README example against the public declarations", () => {
  const readme = readFileSync(join(root, "../history/README.md"), "utf8");
  const snippets = new Map<string, string>();
  for (const match of readme.matchAll(/^```ts\r?\n([\s\S]*?)^```/gm)) {
    snippets.set(join(root, "examples", "snippet-" + snippets.size + ".mts"), match[1]!);
  }
  expect(snippets.size >= 11).toBe(true);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    types: ["node"],
    strict: true,
    noEmit: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    noUnusedLocals: true,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = (path) => snippets.get(resolve(path)) ?? read(path);
  const program = ts.createProgram([...snippets.keys()], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) throw new Error(ts.formatDiagnostics(diagnostics, host));
});

it("runs the signed example, checks persisted results and refuses to overwrite an output directory", async () => {
  const work = mkdtempSync(join(tmpdir(), "typehelm-integration-"));
  const directory = join(work, "saved example");
  const run = () =>
    spawnSync(process.execPath, ["--experimental-strip-types", join(root, "examples/run.ts"), directory], { cwd: work, encoding: "utf8", timeout: 30000 });
  try {
    const child = run();
    if (child.status !== 0) throw child.error ?? new Error(child.stderr);
    const pin = JSON.parse(readFileSync(join(root, "examples/pin.json"), "utf8"));
    expect(JSON.parse(child.stdout)).toMatchObject({
      archiveIntegrity: "matched",
      coverage: "complete",
      root: pin.root.hash,
      agreed: [
        { position: "0", version: "legacy", signature: "valid" },
        { position: "1", version: 0, signature: "valid" },
        { position: "2", version: 1, signature: "valid" },
      ],
      disputed: [{ dependency: "ready" }, { agreement: "disputed", dependency: "blocked", conflicts: ["execution"] }, { dependency: "ready" }],
      offline: { pausedAt: "2", status: "blocked", verifiedSignatures: "3", blocked: "3", replayCommits: 0 },
    });
    const originalManifest = readFileSync(join(directory, "manifest.json"));
    expect(createHash("sha256").update(originalManifest).digest("hex")).toBe(pin.manifestSha256);
    const snapshot = await verifyManifestPin(originalManifest, pin.manifestSha256);
    expect(Buffer.from(encodeCoverageManifest(snapshot))).toEqual(originalManifest);
    const db = new DatabaseSync(join(directory, "state.sqlite"), { readOnly: true });
    try {
      const row = db.prepare("SELECT count(*) AS records, count(DISTINCT operation_id) AS batches FROM results").get();
      expect(row).toMatchObject({ records: 3, batches: 2 });
      const query = guide.match(/^```sql\r?\n([\s\S]*?)^```/m)?.[1];
      if (!query) throw new Error("Missing result query in the integration guide");
      const results = db.prepare(query).all();
      expect(results.map((r) => r.manifest_position)).toEqual(["0", "1", "2"]);
      for (const result of results) expect(result).toMatchObject({ signature: "valid", agreement: "insufficient", dependency: "blocked" });
    } finally {
      db.close();
    }
    const original = readFileSync(join(directory, "history.thar"));
    expect(run().status).toBe(1);
    expect(readFileSync(join(directory, "history.thar"))).toEqual(original);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
