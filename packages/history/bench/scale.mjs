import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { coverageMatrix, missingPositions, workload } from "./workloads.mjs";
import { resolveScaleLimits } from "../dist/scaleLimits.js";
import { startMetrics } from "./metrics.mjs";
import { coverageCost, PackedBitmap } from "../dist/coverage.js";
import { csv } from "./report.mjs";

function run(input, profileMiB) {
  const profile = resolveScaleLimits(profileMiB),
    metrics = startMetrics(profile.maxRssBytes);
  const { positions, partitions, percent } = input;
  const gaps = missingPositions(input);
  let next = gaps.next(),
    missing = 0,
    start = 0,
    payloadBytes = 0,
    runs = 0;
  const segments = { empty: 0, sparse: 0, interval: 0, bitmap: 0 };
  for (let i = 0; i < partitions; i++) {
    const end = Math.floor(((i + 1) * positions) / partitions);
    while (start < end) {
      const stop = Math.min(start + 65536, end),
        bits = new PackedBitmap(stop - start);
      while (!next.done && next.value < stop) {
        bits.add(next.value - start);
        next = gaps.next();
      }
      const cost = coverageCost(bits, profile.verification.maxIntervals);
      payloadBytes += cost.bytes[cost.persistent];
      segments[cost.persistent]++;
      missing += cost.cardinality;
      runs += cost.runs;
      start = stop;
    }
    if (i % 64 === 0) metrics.sample();
  }
  assert(next.done && missing === (positions * percent) / 100);
  return { kind: "coverage", ...input, profileMiB, missing, runs, ...segments, payloadBytes, ...metrics.finish(), environment: metrics.environment };
}
const [prefix, mode = "smoke", ram = "256"] = process.argv.slice(2);
if (prefix === "--child") {
  console.log(JSON.stringify(run(workload(JSON.parse(mode)), Number(ram))));
} else {
  const matrix = [...coverageMatrix()];
  if (mode === "list") console.log(JSON.stringify(matrix));
  else {
    const profiles = ram === "all" ? [128, 256, 512, 1024, 2048] : [Number(ram)];
    const cases =
      mode === "smoke"
        ? matrix.filter((w) => w.positions === 1000000 && w.partitions === 10 && w.percent === 25)
        : mode === "all"
          ? matrix
          : [matrix[Number(mode)]];
    assert(cases.every(Boolean) && prefix, "Expected output prefix, smoke, all or matrix index and RAM profile");
    const results = [];
    for (const profile of profiles)
      for (const input of cases) {
        const start = performance.now();
        const row = JSON.parse(
          execFileSync(
            process.execPath,
            [
              ...(profile === 128 ? ["--max-old-space-size=40", "--max-semi-space-size=2"] : []),
              fileURLToPath(import.meta.url),
              "--child",
              JSON.stringify(input),
              String(profile),
            ],
            { windowsHide: true },
          ),
        );
        row.coldWallMs = performance.now() - start;
        results.push(row);
      }
    writeFileSync(prefix + ".json", JSON.stringify(results), { flag: "wx" });
    writeFileSync(prefix + ".csv", csv(results), { flag: "wx" });
    console.log(JSON.stringify({ cases: results.length, maxRSS: Math.max(...results.map((x) => x.peakRssBytes)), prefix }));
  }
}
