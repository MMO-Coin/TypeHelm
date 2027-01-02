import { AccountRole, address, type Instruction } from "@solana/kit";
import { describe, it, expect, vi } from "vitest";
import { checkFeeAge, createExecutionBudget, proofTips, sampleExecutionFee, type FeeRpc } from "../../src/execution/fees.js";
import { JITO_TIP_ACCOUNTS } from "../../src/jito.js";
import { planProofOperation } from "../../src/proofs/execution.js";
import { adaptiveTransactionBid, planTransactionFees } from "../../src/transactions/fees.js";
import { key } from "../proof-f2.js";
import { planningInput } from "../proof-planning.js";
import { reply } from "../execution-retry.js";

const samples = [0n, 0n, 0n, 9n, 100n].map((prioritizationFee, i) => ({ slot: 100n - BigInt(i), prioritizationFee }));
const rpc = (rows: typeof samples) => ({ getRecentPrioritizationFees: vi.fn(() => reply(rows)) }) as unknown as FeeRpc;
const payer = key(1);

describe("fee sampling and exact bids", () => {
  it("uses distinct recent slots including zeroes, and only names unique writable accounts", async () => {
    const source = rpc([...samples, ...Array(40).fill(samples[4]), { slot: 101n, prioritizationFee: 8000n }, { slot: 60n, prioritizationFee: 8000n }]);
    const accounts = [
      { address: key(2), role: AccountRole.WRITABLE },
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: key(3), role: AccountRole.READONLY },
    ];
    const quote = await sampleExecutionFee(source, payer, [{ programAddress: key(9), accounts }], 100n, {});
    expect(source.getRecentPrioritizationFees).toHaveBeenCalledWith([payer, key(2)]);
    expect(quote).toMatchObject({ percentile: 50, sampleCount: 5, microLamportsPerCU: 0n });
    expect(() => checkFeeAge(quote, 110n)).not.toThrow();
    for (const slot of [99n, 111n]) expect(() => checkFeeAge(quote, slot)).toThrow("Expired");
  });
  it("rejects duplicates with conflicting prices, sparse and stale samples", async () => {
    for (const rows of [[...samples, { slot: 99n, prioritizationFee: 3n }], Array(10).fill(samples[0]), samples.map((s) => ({ ...s, slot: s.slot - 11n }))])
      await expect(sampleExecutionFee(rpc(rows), payer, [], 100n, {})).rejects.toMatchObject({ code: "INVALID_FEE_QUOTE" });
    await expect(sampleExecutionFee({}, payer, [], 100n, {})).rejects.toMatchObject({ code: "FEE_UNAVAILABLE" });
  });
  it("applies custom percentiles without switching away from the approved cap", async () => {
    expect((await sampleExecutionFee(rpc(samples), payer, [], 100n, { percentile: 80 })).microLamportsPerCU).toBe(9n);
  });
  it("rounds a v0 price down to fit and rounds a v1 total up only once", () => {
    expect(adaptiveTransactionBid(0, 300001, 12n, 3n)).toEqual({ version: 0, microLamportsPerCU: 9n });
    expect(adaptiveTransactionBid(1, 300001, 12n, 10n)).toEqual({ version: 1, priorityFeeLamports: 4n });
    expect(adaptiveTransactionBid(1, 1400000, 1n, 1n)).toEqual({ version: 1, priorityFeeLamports: 1n });
    for (const version of [0, 1] as const)
      for (const cap of [0n, 1n, 99n]) {
        const bid = adaptiveTransactionBid(version, 1400000, (1n << 64n) - 1n, cap);
        expect(planTransactionFees({ ...bid, computeUnitLimit: 1400000 }).priorityFeeLamports).toBeLessThanOrEqual(cap);
      }
  });
});

function transfer(lamports: bigint): Instruction {
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2);
  data.writeBigUInt64LE(lamports, 4);
  return {
    programAddress: address("11111111111111111111111111111111"),
    data,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: JITO_TIP_ACCOUNTS[0], role: AccountRole.WRITABLE },
    ],
  };
}
async function operation(after: Instruction[] = []) {
  const input = await planningInput(0);
  return {
    operationId: "fee-policy",
    request: { ...input, version: 1 as const, after, v1: { ...input.v1, baseFeeLamports: 5000n } },
    policy: {
      version: 1,
      maxTransactions: 3,
      maxAttempts: 1,
      maxPriorityFeeLamports: 300n,
      maxTipLamports: 1000n,
      maxRentLamports: 0n,
      maxTotalFeeLamports: 5100n,
    },
  };
}

describe("execution spending limits", () => {
  it("separates tips from network fees and blocks excess or disguised tip transfers", async () => {
    const settings = await operation([transfer(1000n)]);
    const plan = await planProofOperation(settings, "protected");
    const budget = createExecutionBudget(plan);
    expect(budget.snapshot()).toMatchObject({ remainingFeeLamports: 5100n, remainingTipLamports: 1000n });
    expect(proofTips(payer, settings.request.after)).toBe(1000n);
    const excess = await planProofOperation(await operation([transfer(999n), transfer(2n)]), "protected");
    expect(() => createExecutionBudget(excess)).toThrow("maxTipLamports");
    expect(() => proofTips(payer, [{ ...transfer(1n), programAddress: key(9) }])).toThrow("Unexpected tip");
  });
  it("preserves fixed bids and rejects mixed settings", async () => {
    const settings = await operation();
    const fixed = { ...settings, request: { ...settings.request, v1: { ...settings.request.v1, priorityFeeLamports: 44n } } };
    const plan = await planProofOperation(fixed, "rpc");
    expect(createExecutionBudget(plan).allowance(plan.steps[0])).toEqual({ total: 5044n, priority: 44n });
    await expect(planProofOperation({ ...fixed, adaptiveFees: {} }, "rpc")).rejects.toMatchObject({ code: "INVALID_EXECUTION_INTENT" });
  });
  it("limits the bid by the packet cap and binds the adaptive policy across restarts", async () => {
    const settings = await operation();
    const request = { ...settings.request, maxTransactionFeeLamports: 5050n };
    const plan = await planProofOperation({ ...settings, request, adaptiveFees: {} }, "rpc");
    expect(createExecutionBudget(plan).allowance(plan.steps[0])).toEqual({ total: 5050n, priority: 50n });
    const other = await planProofOperation({ ...settings, request, adaptiveFees: { percentile: 90 } }, "rpc");
    expect(other.executionId).toBe(plan.executionId);
    expect(other.digest).not.toBe(plan.digest);
  });
});
