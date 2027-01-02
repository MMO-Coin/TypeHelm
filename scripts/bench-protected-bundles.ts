import assert from "node:assert/strict";
import { executeProtectedBundle } from "../src/execution/node.js";
import { bundleExample } from "../test/execution-bundle.js";
import { measure, percentiles } from "./adoption-metrics.ts";

export async function benchmarkBundles(version: 0 | 1, count: number, rounds: number) {
  const planning: number[] = [],
    endToEnd: number[] = [];
  let fees = 0n,
    tips = 0n;
  for (let i = 0; i < rounds; i++) {
    const f = await bundleExample(count, version);
    const start = performance.now();
    const result = await measure(endToEnd, () =>
      executeProtectedBundle(f.options, async (review) => {
        planning.push(performance.now() - start);
        assert.equal(review.members.length, count);
        return f.approve(review);
      }),
    );
    assert.equal(result.status, "completed");
    assert.equal(new Set(result.signatures).size, count);
    for (const call of [f.simulateBundle, f.approve, f.send, f.verifyEffects]) assert.equal(call.mock.calls.length, 1);
    assert.equal(f.methods.sendTransaction.mock.calls.length, 0, "Unexpected public fallback");
    assert.equal(result.budget.totalLamports, BigInt(count) * 5000n + 1000n);
    assert.equal(result.budget.tipLamports, f.tip.lamports);
    fees += result.budget.networkFeeLamports;
    tips += result.budget.tipLamports;
    f.leases.close();
  }
  assert.equal(fees, BigInt(rounds * count) * 5000n);
  return {
    version,
    members: count,
    rounds,
    planningMs: percentiles(planning),
    endToEndMs: percentiles(endToEnd),
    feeLamports: String(fees),
    tipLamports: String(tips),
  };
}
