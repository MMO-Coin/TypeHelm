import { it, expect } from "vitest";
import { writeFileSync } from "node:fs";
import { checkLock } from "../../scripts/bench-adoption.ts";
import { benchmarkLanding } from "../../scripts/bench-transaction-landing.ts";
import { benchmarkBundles } from "../../scripts/bench-protected-bundles.ts";
import { percentiles } from "../../scripts/adoption-metrics.ts";
import { browserReport } from "../../scripts/qualify-browser-restarts.ts";
import { validateRecovery } from "../../scripts/qualify-adoption-recovery.ts";
import { partitions, workers, raceLabel } from "../fixtures/adoption/failure-matrix.js";

it("refuses unhashed or redirected dependency resolutions", () => {
  const pin = "sha512-" + "A".repeat(86) + "==";
  const sample = "\npackages:\n  dependency@1:\n    resolution: {integrity: " + pin + "}\n\nsnapshots:\n";
  expect(checkLock(sample)).toBe(1);
  expect(() => checkLock(sample.replace(pin, ""))).toThrow();
  expect(() => checkLock(sample.replace(pin, pin + ", tarball: file:local"))).toThrow();
});

it("rejects missing, duplicate or skipped coverage", () => {
  const results = ["adoption-failure.test.ts", "adoption-concurrency.test.ts"].map((name, i) => ({
    name,
    status: "passed",
    assertionResults: (i ? workers.map(raceLabel) : partitions.map((p) => p.title + " full")).map((title) => ({ title, status: "passed" })),
  }));
  expect(validateRecovery(10368, results).total).toBe(62208);
  expect(() => validateRecovery(10367, results)).toThrow();
  results[0].assertionResults[1].status = "pending";
  expect(() => validateRecovery(10368, results)).toThrow();
  results[0].assertionResults[1] = results[0].assertionResults[0];
  expect(() => validateRecovery(10368, results)).toThrow();
  expect(() => browserReport([])).toThrow();
  expect(() => percentiles([NaN])).toThrow();
  expect(() => percentiles([-1])).toThrow();
  expect(percentiles(Array.from({ length: 100 }, (_, i) => i + 1))).toEqual({ samples: 100, p50: 50, p95: 95, p99: 99, max: 100 });
});

it(
  "measures landing, settlement and atomic protected delivery with one approval per bundle",
  async () => {
    const out = process.env.TYPEHELM_ADOPTION_OUTPUT;
    const start = process.memoryUsage().rss;
    let peak = start;
    const landing = [],
      bundles = [];
    for (const version of [0, 1] as const) {
      const row = await benchmarkLanding(version, out ? 100 : 2);
      expect(row.remainingBlocks.p50).toBeGreaterThan(0);
      expect(row.recovered).toBe(out ? 20 : 1);
      expect(row.backlog).toBe(0);
      landing.push(row);
      peak = Math.max(peak, process.memoryUsage().rss);
      for (const members of [2, 5]) {
        const group = await benchmarkBundles(version, members, out ? 25 : 1);
        expect(group.planningMs.samples).toBe(group.rounds);
        bundles.push(group);
        peak = Math.max(peak, process.memoryUsage().rss);
      }
    }
    const sampledRssGrowthBytes = peak - start;
    expect(sampledRssGrowthBytes).toBeLessThan(256 * 1024 * 1024);
    if (out) writeFileSync(out, JSON.stringify({ landing, bundles, sampledRssGrowthBytes }), { flag: "wx" });
  },
  process.env.TYPEHELM_ADOPTION_OUTPUT ? 600000 : 60000,
);
