import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildExample } from "./archive.ts";
import { checkSources } from "./providers.ts";

const cli = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const output = process.argv[2];
assert(process.argv.length <= 3 && output !== "", "Supply at most one new output directory");
const directory = output ? resolve(output) : mkdtempSync(join(tmpdir(), "typehelm-example-"));
if (output) mkdirSync(directory);

function observer(expectedExit: number, ...args: string[]) {
  const child = spawnSync(process.execPath, ["--no-warnings", cli, ...args], { cwd: directory, encoding: "utf8", timeout: 15000 });
  if (child.error) throw child.error;
  assert.equal(child.status, expectedExit, child.stderr || child.stdout);
  return JSON.parse(child.stdout);
}

try {
  const { root, records, coverage } = await buildExample(directory);
  const agreed = await checkSources(records, coverage, false);
  const disputed = await checkSources(records, coverage, true);
  assert.deepEqual(
    agreed.map((row) => row.dependency),
    ["ready", "ready", "ready"],
  );
  assert.deepEqual(
    disputed.map((row) => row.dependency),
    ["ready", "blocked", "ready"],
  );
  assert.deepEqual(disputed[1]!.conflicts, ["execution"]);

  const config = ["--config", "pin.json", "--manifest", "manifest.json"];
  const archive = ["--archive", "history.thar"];
  const state = ["--state", "state.sqlite"];
  const verified = observer(0, "verify-archive", ...config, ...archive);
  assert.equal(verified.root.hash, root.hash);
  assert.equal(verified.coverage.status, "complete");

  // Run without providers. Signature validity alone leaves each record blocked.
  const first = observer(4, "verify-history", ...config, ...archive, ...state, "--max-batches", "1", "--expect-head", "new");
  assert.equal(first.nextIndex, "2");
  const saved = observer(0, "status", ...state);
  assert.equal(saved.operationId, first.operationId);
  const end = observer(3, "resume", ...config, ...state, "--expect-head", first.operationId);
  assert.equal(end.committedBatches, 1);
  assert.equal(end.totals.validSignatures, "3");
  assert.equal(end.totals.blocked, "3");
  const replay = observer(3, "resume", ...config, ...state, "--expect-head", end.operationId);
  assert.equal(replay.committedBatches, 0);
  assert.equal(replay.operationId, end.operationId);
  console.log(
    JSON.stringify(
      {
        archiveIntegrity: verified.archiveIntegrity,
        root: root.hash,
        coverage: verified.coverage.status,
        agreed,
        disputed,
        offline: {
          status: end.status,
          pausedAt: first.nextIndex,
          verifiedSignatures: end.totals.validSignatures,
          blocked: end.totals.blocked,
          replayCommits: replay.committedBatches,
        },
        directory: output ? directory : undefined,
      },
      null,
      2,
    ),
  );
} finally {
  if (!output) rmSync(directory, { recursive: true, force: true });
}
