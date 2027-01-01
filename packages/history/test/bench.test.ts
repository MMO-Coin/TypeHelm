import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

function run(mode: string, arg: string, rssMiB = 256) {
  return spawnSync(process.execPath, ["--max-old-space-size=64", "--max-semi-space-size=4", "bench/" + mode + ".mjs", arg], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    encoding: "utf8",
    timeout: 30000,
    env: { ...process.env, HISTORY_RSS_MIB: String(rssMiB) },
  });
}

it.each([
  ["signed", "1025", { verified: 1025, batches: 9, requests: 18 }],
  ["recovery", "513", { committed: 513, interruptedAt: 384, replayed: 128 }],
  ["coverage", "smoke", { cases: 12, checkedBlocks: 120000, sizesMillions: [300] }],
  ["coverage", "sweep", { checked: 300000000, missing: 75000000, pages: 4578, pageBytes: 8192 }],
] as const)("runs the %s workload under a small V8 heap", (mode, arg, expected) => {
  const child = run(mode, arg);
  if (child.status !== 0) throw child.error ?? new Error(child.stderr);
  const report = JSON.parse(child.stdout);
  expect(report).toMatchObject({ mode, ...expected });
  expect(report.peakRssBytes > 0 && report.peakRssBytes <= report.budgetMiB * 1048576).toBe(true);
  expect(report.peakHeapBytes > 0 && report.peakHeapBytes <= report.heapLimitBytes).toBe(true);
  if (mode === "signed") {
    expect(report.frameBytes > report.payloadBytes).toBe(true);
    expect(report.maxBatchBytes <= 65536).toBe(true);
  }
  if (mode === "recovery") {
    expect(report.maxCheckpointBytes > 0 && report.maxCheckpointBytes <= 16384).toBe(true);
    expect(report.archiveBytes > 0 && report.archiveBytes < report.frameBytes).toBe(true);
    expect(report.root).toBe("889ac5e8ed644b9ab206c726347b87d2a7f30481ce8beb280d58e696b4d84145");
  }
});

it("fails the benchmark when RSS crosses the requested ceiling", () => {
  const child = run("signed", "1", 1);
  expect(child.status).toBe(1);
  expect(child.stderr.includes("Peak RSS")).toBe(true);
  expect(child.stdout).toBe("");
});
