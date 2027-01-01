import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeManifestDigest, createArchiveCatalog, verifyManifestPin } from "@typehelm/history/reconstruction";
import { buildExample } from "./archive.ts";
import pin from "./pin.json" with { type: "json" };

const cli = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const v3 = process.argv[2] === "--v3";
const output = v3 ? undefined : process.argv[2];
assert(process.argv.length <= 3 && output !== "", "Supply at most one new output directory");
const dir = output ? resolve(output) : mkdtempSync(join(tmpdir(), "typehelm-reconstruct-"));
if (output) mkdirSync(dir);
function run(exit: number, ...args: string[]) {
  const child = spawnSync(process.execPath, ["--no-warnings", cli, ...args], { cwd: dir, encoding: "utf8", timeout: 30000 });
  if (child.error) throw child.error;
  assert.equal(child.status, exit, child.stderr || child.stdout);
  return JSON.parse(child.stdout);
}
try {
  // The example starts with a signed block and a separately shipped pin.
  const { root } = await buildExample(dir);
  const bundle = join(dir, "bundle");
  mkdirSync(join(bundle, "archives"), { recursive: true });
  copyFileSync(join(dir, "manifest.json"), join(bundle, "manifest.json"));
  copyFileSync(join(dir, "history.thar"), join(bundle, "archives/part-000001.thar"));
  const bytes = readFileSync(join(bundle, "manifest.json"));
  const accepted = await verifyManifestPin(bytes, pin.manifestSha256);
  const manifestDigest = await computeManifestDigest(accepted);
  // These inputs are small local fixtures. Stream larger parts from disk.
  const source = {
    seekable: false as const,
    readFile: (path: string) => (path === "manifest.json" ? bytes : null),
    openPart: (i: number) => {
      assert.equal(i, 0);
      return readFileSync(join(bundle, "archives/part-000001.thar"));
    },
  };
  const catalog = await createArchiveCatalog(source, { treeId: root.treeId, partCount: 1, manifestKind: "inline" });
  assert.deepEqual(catalog.catalog.expectedRoot, root);
  assert.equal(catalog.catalog.manifestDigest, manifestDigest);
  writeFileSync(join(bundle, "catalog.json"), catalog.bytes, { flag: "wx" });
  writeFileSync(join(dir, "trust.json"), JSON.stringify({ ...pin, manifestDigest, catalogDigest: catalog.catalogDigest }), { flag: "wx" });
  const config = ["--config", "trust.json", "--bundle", "bundle"];
  const layout = v3 ? ["--storage", "v3"] : [];
  const state = [...config, "--state", "work.sqlite", ...layout];
  const checked = run(0, "verify-bundle", ...config);
  assert.equal(checked.rootHash, root.hash);
  const first = run(4, "reconstruct", ...state, "--partitions", "2", "--max-batches", "1", "--expect-head", "new");
  const saved = run(0, "reconstruction-status", "--state", "work.sqlite", ...layout);
  assert.equal(saved.operationId, first.operationId);
  // No RPC readers were supplied. The offline receipt must stay incomplete.
  const end = run(3, "resume-reconstruction", ...state, "--expect-head", first.operationId);
  assert.equal(end.finding, "incomplete");
  const exported = run(0, "export-receipt", ...state, "--observer", "offline", "--output", "offline.json");
  const replay = run(3, "verify-receipt", ...state, "--receipt", "offline.json");
  assert.equal(replay.status, "matched");
  if (v3) {
    const stored = run(0, "storage-inspect", "--state", "work.sqlite");
    assert(Number(stored.chunkBytes) > 0);
    const audited = run(3, "audit", ...state, "--receipt", "offline.json");
    assert.equal(audited.evidenceComplete, false);
    assert.equal(audited.integrity, "matched");
  }
  assert.equal(replay.commitmentDigest, exported.commitmentDigest);
  console.log(
    JSON.stringify({
      root: checked.rootHash,
      pausedAt: first.importedRecords,
      archiveIntegrity: end.archiveIntegrity,
      readyRecords: end.readyRecords,
      finding: replay.finding,
      receipt: replay.status,
      directory: output ? dir : undefined,
    }),
  );
} finally {
  if (!output) rmSync(dir, { recursive: true, force: true });
}
