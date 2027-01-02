import { expect, it } from "vitest";
import { executionMetrics, executionHealth } from "../../src/execution.js";
import { fees } from "../execution-journal.js";

it("counts observed events and verified charges without rounding or treating estimates as spending", () => {
  const high = 2n ** 60n;
  const metrics = executionMetrics([], {
    events: ["retry", "retry", "contention", "rpc-disagreement"],
    settled: [{ ...fees, baseLamports: high, tipLamports: 5n, refundLamports: 20n }],
    evidence: [
      { status: "verified", coverage: "complete" },
      { status: "disputed", coverage: "complete" },
      { status: "unresolved", coverage: "incomplete" },
      { status: "unresolved", coverage: "unknown" },
    ],
  });
  expect(metrics).toMatchObject({
    retries: 2,
    workerContention: 1,
    rpcDisagreements: 1,
    historyComplete: 1,
    historyDisputed: 1,
    historyIncomplete: 1,
    historyUnknown: 1,
    feeLamports: String(high + 205n),
    outstandingRentLamports: "103",
  });
  expect(executionHealth(metrics)).toBe("disputed");
  expect(executionMetrics([]).settledSamples).toBe(0);
});
it("preserves unresolved effects even when historical coverage is complete", () => {
  const metrics = executionMetrics([], { evidence: [{ status: "unresolved", coverage: "complete" }] });
  expect(metrics).toMatchObject({ historyComplete: 1, unresolvedEvidence: 1 });
  expect(executionHealth(metrics)).toBe("attention");
});
it("flags missing rent history and rejects invalid charges", () => {
  const m = executionMetrics([], { settled: [{ ...fees, refundLamports: 200n }] });
  expect(m.outstandingRentLamports).toBeNull();
  expect(executionHealth(m)).toBe("attention");
  for (const n of [-1n, 1n << 64n]) expect(() => executionMetrics([], { settled: [{ ...fees, tipLamports: n }] })).toThrow();
});
