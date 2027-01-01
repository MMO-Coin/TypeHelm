import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { startMetrics } from "./metrics.mjs";
import { dataset, width } from "./qualificationDataset.mjs";
import { audit } from "./qualificationAudit.mjs";
import { verifyTransactionSignatures } from "../dist/index.js";
import { createCoverage, markRetrieved, applyVerificationResult, isCoverageComplete } from "../dist/coverage.js";
import { CoveragePersistence } from "../dist/recoveryApi.js";
import { createFilesystemCoverageStore } from "../dist/adapters/filesystem.js";
const rounds = Number(process.argv[2] ?? 8);
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 1024);
const metrics = startMetrics(512 << 20),
  samples = [];
const directory = mkdtempSync(join(tmpdir(), "typehelm-phases-"));
try {
  for (let p = 0; p < rounds; p++) {
    const { bytes, meta } = dataset(p, rounds * width);
    const start = performance.now();
    await audit(p, meta, bytes, {
      create: (index, providerSet) => createCoverage(index, { providerSet }),
      async finish(times, tracker, records, results) {
        const coverageStart = performance.now();
        for (const [i, record] of records.entries()) {
          const claim = await markRetrieved(tracker, record);
          applyVerificationResult(tracker, claim, results[i].result);
        }
        assert(isCoverageComplete(tracker));
        const commit = performance.now();
        const store = createFilesystemCoverageStore(join(directory, String(p)));
        const persistence = new CoveragePersistence(tracker, { partitionId: 0, partitionCount: 1, evidenceRef: "synthetic-" + p }, store);
        const head = await (await persistence.begin(null)).commit();
        assert.equal((await persistence.load()).digest, head.digest);
        const stop = performance.now();
        // Measure isolated signature cost separately from the full verification loop.
        for (const r of records) assert.equal(await verifyTransactionSignatures(r.transactionBytes), "valid");
        const sample = {
          ...times,
          coverage: commit - coverageStart,
          checkpoint: stop - commit,
          replayAndCheckpoint: stop - start,
          signatureOnly: performance.now() - stop,
        };
        samples.push(sample);
      },
    });
    metrics.sample();
  }
  const phases = {};
  for (const key of Object.keys(samples[0])) {
    const ms = samples.map((s) => s[key]).sort((a, b) => a - b);
    const avgMs = ms.reduce((sum, x) => sum + x) / rounds;
    phases[key] = { avgMs, p50Ms: ms[Math.ceil(rounds * 0.5) - 1], p95Ms: ms[Math.ceil(rounds * 0.95) - 1], recordsPerSecond: (width * 1000) / avgMs };
  }
  console.log(JSON.stringify({ rounds, records: width * rounds, synthetic: true, phases, environment: metrics.environment, ...metrics.finish() }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
