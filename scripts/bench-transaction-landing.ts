/** Run inside the offline Vitest application harness. No remote endpoints. */
import assert from "node:assert/strict";
import { createEconomicVerifier, createLandingCoordinator, resumeLandingExecution } from "../src/execution.js";
import { walletReview, snapshotEffects } from "../src/execution/wallet/review.js";
import { transactionExample } from "../test/transaction-execution.js";
import { measure, percentiles } from "./adoption-metrics.ts";

export async function benchmarkLanding(version: 0 | 1, rounds: number) {
  const prepare: number[] = [],
    review: number[] = [],
    lifetime: number[] = [],
    submit: number[] = [],
    confirm: number[] = [],
    verify: number[] = [],
    resume: number[] = [];
  let fees = 0n,
    rent = 0n,
    backlog = 0,
    peakBacklog = 0,
    recovered = 0;
  for (let i = 0; i < rounds; i++) {
    const f = await transactionExample(version);
    const payer = f.payer.address;
    const operation = { ...f.options.operation, nonce: BigInt(i + 1) };
    const recipient = operation.beneficiary;
    f.control.level = "finalized";
    f.control.height = BigInt(100 + (i % 100));
    let visible = i % 5 !== 0;
    let accepted: number | undefined;
    const send = f.methods.sendTransaction.getMockImplementation()!;
    f.methods.sendTransaction.mockImplementation((wire) => ({
      send: async () => {
        const result = await measure(submit, () => send(wire).send());
        accepted = performance.now();
        return result;
      },
    }));
    const verifyEffects = createEconomicVerifier(
      {
        operation,
        feeLamports: 5000n,
        balances: [
          { address: recipient, token: null, before: 10n, delta: 4n },
          { address: payer, token: null, before: 10000n, delta: -4n },
        ],
        rent: [{ account: recipient, payer, lamports: 80n }],
      },
      async (tx) =>
        visible
          ? {
              operation,
              signature: tx.signature,
              slot: tx.slot,
              balances: [
                { address: recipient, before: { amount: 10n, token: null }, after: { amount: 94n, token: null } },
                { address: payer, before: { amount: 10000n, token: null }, after: { amount: 4916n, token: null } },
              ],
            }
          : null,
    );
    let verified = 0;
    const options = {
      ...f.options,
      operation,
      rentLamports: 80n,
      policy: { ...f.options.policy, maxRentLamports: 80n },
      verifyEffects: async (...args: Parameters<typeof verifyEffects>) => {
        if (accepted !== undefined) {
          confirm.push(performance.now() - accepted);
          accepted = undefined;
        }
        const result = await measure(verify, () => verifyEffects(...args));
        if (result === "verified") verified++;
        return result;
      },
    };
    const policy = { pollIntervalMs: 1 };
    const c = await createLandingCoordinator(options, policy);
    const item = await measure(prepare, () => c.prepareExecution());
    const display = await measure(review, () =>
      walletReview(
        item,
        "solana:localnet",
        snapshotEffects({
          tokenAmounts: [],
          expectedBalanceChanges: [
            { account: recipient, mint: null, amount: 84n },
            { account: payer, mint: null, amount: -5084n },
          ],
          minimumOutput: null,
        }),
        options.policy,
      ),
    );
    assert(display.programAddresses.includes(operation.programAddress));
    const signer = {
      ...f.payer,
      signTransactions: async (...args: Parameters<typeof f.payer.signTransactions>) => {
        const remaining = item.transaction.lastValidBlockHeight - f.control.height;
        assert(remaining > 0n);
        lifetime.push(Number(remaining));
        return f.payer.signTransactions(...args);
      },
    };
    const status = await c.submitExecution(item, [signer]);
    let settled = c;
    if (!visible) {
      assert.equal(status, "pending");
      peakBacklog = Math.max(peakBacklog, ++backlog);
      visible = true;
      settled = await measure(resume, () => resumeLandingExecution(options, c.executionId, policy));
      assert.equal(settled.status, "completed");
      backlog--;
      recovered++;
    } else assert.equal(status, "completed");
    assert.equal(f.methods.sendTransaction.mock.calls.length, 1);
    assert.equal(verified, 1);
    assert.equal(settled.budget.networkFeeLamports, 5000n);
    assert.equal(item.fees.rentLamports, 80n);
    fees += settled.budget.networkFeeLamports!;
    rent += item.fees.rentLamports - item.fees.refundLamports;
  }
  for (const samples of [prepare, review, lifetime, submit, confirm]) assert.equal(samples.length, rounds);
  assert.equal(fees + rent, BigInt(rounds) * (10000n - 4916n - 4n));
  assert.equal(backlog, 0);
  return {
    version,
    rounds,
    preparationMs: percentiles(prepare),
    walletReviewMs: percentiles(review),
    remainingBlocks: percentiles(lifetime),
    submissionMs: percentiles(submit),
    confirmationMs: percentiles(confirm),
    effectVerificationMs: percentiles(verify),
    recoveryMs: percentiles(resume),
    backlog,
    peakBacklog,
    recovered,
    feeLamports: String(fees),
    rentOutstandingLamports: String(rent),
  };
}
