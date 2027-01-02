import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { benchmarkExecution } from "../../scripts/bench-execution.ts";
import { benchmarkRecovery, latency } from "../../scripts/bench-recovery.ts";
import { qualifyRuns } from "../../scripts/smoke-execution.ts";

const reference = (version: string) => readFileSync(new URL("../../docs/proofs-agave-" + version + ".jsonl", import.meta.url), "utf8");
const current = reference("4.5.2"),
  older = reference("3.1.10");
const edit = (name: string, patch: object) =>
  current
    .trim()
    .split("\n")
    .map((line) => {
      const row = JSON.parse(line);
      return row.name === name && row.version === 0 ? JSON.stringify({ ...row, ...patch }) : line;
    })
    .join("\n");

describe("P2.13 execution measurements", () => {
  it("retains the complete wire matrix and counts every separate approval", async () => {
    const result = await benchmarkExecution();
    expect(result.rows).toBeUndefined();
    expect(result.packets).toEqual({ cases: 6996, fits: 3461 });
    expect(result.coverage).toMatchObject([
      { version: 0, depths: 64, accounts: 16, cases: 3501, fit: 555 },
      { version: 1, depths: 64, accounts: 16, cases: 3495, fit: 2906 },
    ]);
    expect(result.approvals).toHaveLength(12);
    for (const row of result.approvals) {
      expect(row.votes).toHaveLength(row.members);
      expect([row.members, row.threshold]).toEqual({ council: [3, 2], development: [5, 3], governance: [9, 5] }[row.profile]);
      const self = result.approvals.find((x) => x.version === row.version && x.profile === row.profile && !x.sponsored)!;
      expect(row.votes.every((n) => n === self.votes[0] + (row.sponsored ? 96 : 0))).toBe(true);
      expect(row.thresholdBytes).toBe(row.proposalBytes + row.votes[0] * row.threshold + row.executeBytes);
    }
  }, 60000);
  it("uses nearest ranks and rejects invalid samples", () => {
    const times = Array.from({ length: 100 }, (_, i) => 100 - i);
    expect(latency(times)).toEqual({ samples: 100, p50: 50, p95: 95, p99: 99 });
    expect(times[0]).toBe(100);
    for (const bad of [[], [NaN], [-1], [Infinity]]) expect(() => latency(bad)).toThrow();
  });
  it("checks all 16 restart boundaries for both versions through each driver", async () => {
    const { memory, fakeIndexedDB } = await benchmarkRecovery(2);
    expect(memory.boundaries).toHaveLength(32);
    expect(fakeIndexedDB.boundaries).toEqual(memory.boundaries);
    for (const driver of [memory, fakeIndexedDB])
      for (const values of [driver.readMs, driver.writeMs]) {
        expect(values.samples).toBe(108);
        expect(values.p99).toBeGreaterThanOrEqual(values.p95);
        expect(values.p95).toBeGreaterThanOrEqual(values.p50);
      }
    await expect(benchmarkRecovery(0)).rejects.toThrow();
  });
  it("requires three comparable runs and explicit older-validator scope", () => {
    expect(qualifyRuns([current, current, current])).toMatchObject({ versions: [0, 1], review: [], peakStackBytes: null, peakHeapBytes: null });
    expect(qualifyRuns([older, older, older], true).versions).toEqual([0]);
    expect(() => qualifyRuns([older, older, older])).toThrow();
    expect(() => qualifyRuns([current, older, current])).toThrow();
    expect(() => qualifyRuns([current, current])).toThrow();
  });
  it("flags median CU and SBF growth above five percent without reacting to one outlier", () => {
    const slow = edit("F2", { cu: 6553 }).replace('"f1":8648', '"f1":10000');
    const limit = edit("F2", { cu: 6552 });
    expect(qualifyRuns([slow, current, limit]).review).toEqual([]);
    expect(qualifyRuns([slow, slow, current]).review).toEqual(["f1", "v0/F2"]);
  });
  it("allows the two independent cache readers to finish in either order", () => {
    const lines = current.trim().split("\n");
    const i = lines.findIndex((x) => x.includes('"cached-0"'));
    [lines[i], lines[i + 1]] = [lines[i + 1], lines[i]];
    expect(qualifyRuns([current, current, lines.join("\n")]).review).toEqual([]);
  });
  it("rejects missing, extra, downgraded, mispriced or inconsistent validator observations", () => {
    const packet = current.split("\n").find((x) => x.includes('"name":"F1"'))!;
    for (const bad of [
      current.replace(packet, ""),
      current.replace(packet, packet + "\n" + packet),
      edit("F1", { version: 1 }),
      edit("F2", { wireBytes: 1 }),
      edit("F1", { signers: 2 }),
      edit("temporary", { rentRefunded: "0" }),
      edit("incremental", { transactions: 1 }),
      edit("temporary-2", { cu: 1 }),
      edit("competing-claims", { confirmed: 2 }),
      edit("shared-cache", { sharedWritable: 1 }),
      edit("sponsored-F2", { fee: 0 }),
    ]) {
      expect(() => qualifyRuns([current, current, bad])).toThrow();
    }
  });
});
