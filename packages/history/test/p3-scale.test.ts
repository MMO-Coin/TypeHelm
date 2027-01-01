import { expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { computeMerkleRoot, decodeHistoricalArchive } from "../src/index.js";

it("checks the 840 scenarios, accounting and cold process report", () => {
  const run = (...args: string[]) => execFileSync(process.execPath, ["bench/scale.mjs", ...args], { encoding: "utf8" });
  expect(JSON.parse(run("matrix", "list"))).toHaveLength(840);
  const directory = mkdtempSync(join(tmpdir(), "history-scale-"));
  try {
    const prefix = join(directory, "sample");
    run(prefix, "0", "256");
    const [row] = JSON.parse(readFileSync(prefix + ".json", "utf8"));
    expect(row).toMatchObject({ positions: 1000000, partitions: 1, missing: 10000, kind: "coverage" });
    expect(row.peakRssBytes).toBeLessThanOrEqual(256 * 2 ** 20);
    expect(row.coldWallMs).toBeGreaterThan(row.elapsedMs);
    expect(
      readFileSync(prefix + ".csv", "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 30000);

it("reconstructs the global root independently after a killed writer and reverse retry", async () => {
  const directory = mkdtempSync(join(tmpdir(), "history-qualification-"));
  const dir = join(directory, "5123");
  try {
    const job = spawnSync(process.execPath, ["bench/qualification.mjs", dir, "5123", "2"], { encoding: "utf8", timeout: 60000 });
    expect(job.status, job.stderr).toBe(0);
    const result = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
    expect(result).toMatchObject({ verified: 5123, forcedRestart: true, status: "rehearsal", parts: 6 });
    const scope = {
      genesisHash: "1".repeat(31) + "2",
      programId: "1".repeat(31) + "3",
      startSlot: 1n,
      endSlotExclusive: 1n << 64n,
      commitment: "finalized" as const,
      filterVersion: 1,
      orderingVersion: 1,
    };
    const opts = { scope, treeId: "qualification-v1", limits: { maxBatchRecords: 1024 } };
    async function* frames() {
      for (let i = 0; i < result.parts; i++) {
        const meta = JSON.parse(readFileSync(join(dir, i + ".thar.json"), "utf8"));
        const archive = await decodeHistoricalArchive(readFileSync(join(dir, i + ".thar")), { ...meta.root, leafCount: BigInt(meta.root.leafCount) }, opts);
        yield* archive.records;
      }
    }
    expect((await computeMerkleRoot(frames(), opts)).hash).toBe(result.root.hash);
    const skipped = spawnSync(process.execPath, ["bench/qualification.mjs", join(directory, "5000000"), "5000000", "1"], { encoding: "utf8" });
    expect(skipped.status).not.toBe(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 90000);
