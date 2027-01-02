import { it, expect } from "vitest";
import { benchmarkConcurrency } from "../../scripts/bench-execution-concurrency.ts";
import { workers, raceLabel } from "../fixtures/adoption/failure-matrix.js";

for (const count of workers) {
  it(
    raceLabel(count),
    async () => {
      const rounds = process.env.TYPEHELM_ADOPTION_SWEEP === "1" ? 20 : 2;
      const result = await benchmarkConcurrency(rounds, count);
      expect(result.busyTimeoutMs).toBe(5000);
      expect(result.contentions).toBe(rounds);
      expect(result.roundMs.samples).toBe(rounds);
    },
    150000,
  );
}
