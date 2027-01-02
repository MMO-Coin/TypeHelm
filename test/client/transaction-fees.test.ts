import { describe, expect, it } from "vitest";
import { planTransactionFees, type TransactionFeeRequest } from "../../src/transactions.js";
import { priorityFeeLamports } from "../../src/compute.js";

const max = (1n << 64n) - 1n;
const v0 = { computeUnitLimit: 220001, microLamportsPerCU: 1000n, baseFeeLamports: 10000n };
const v1 = { version: 1, computeUnitLimit: 220001, priorityFeeLamports: 221n, baseFeeLamports: 10000n } as const;

describe("transaction fee planning", () => {
  it("rounds the v0 fee once on the requested CU limit and retains bigint precision", () => {
    expect(planTransactionFees(v0)).toEqual({ version: 0, priorityFeeLamports: 221n, baseFeeLamports: 10000n, transactionFeeLamports: 10221n });
    for (const computeUnitLimit of [1, 99999, 1000000, 1400000]) {
      for (const microLamportsPerCU of [0n, 1n, 100n, (1n << 54n) + 7n]) {
        const result = planTransactionFees({ version: 0, computeUnitLimit, microLamportsPerCU });
        expect(result.priorityFeeLamports).toBe(priorityFeeLamports(computeUnitLimit, microLamportsPerCU));
        expect(result.transactionFeeLamports).toBeNull();
      }
    }
  });

  it("preserves a fixed v1 bid at every CU limit without guessing a base fee", () => {
    expect(planTransactionFees(v1)).toEqual(planTransactionFees({ ...v1, computeUnitLimit: 1 }));
    expect(planTransactionFees({ version: 1, computeUnitLimit: 1400000, priorityFeeLamports: max })).toEqual({
      version: 1,
      priorityFeeLamports: max,
      baseFeeLamports: null,
      transactionFeeLamports: null,
    });
    expect(planTransactionFees({ computeUnitLimit: 1, baseFeeLamports: 0n }).transactionFeeLamports).toBe(0n);
  });

  it.each([v0, v1])("enforces exact priority and total caps without changing the bid (%#)", (input) => {
    const capped = { ...input, maxPriorityFeeLamports: 221n, maxTransactionFeeLamports: 10221n };
    expect(planTransactionFees(capped).transactionFeeLamports).toBe(10221n);
    for (const policy of [{ maxPriorityFeeLamports: 220n }, { maxTransactionFeeLamports: 10220n }])
      expect(() => planTransactionFees({ ...capped, ...policy })).toThrowError(expect.objectContaining({ code: "FEE_CAP_EXCEEDED" }));
    expect(() => planTransactionFees({ ...capped, baseFeeLamports: undefined })).toThrowError(expect.objectContaining({ code: "FEE_UNAVAILABLE" }));
  });

  it("rejects incompatible units, invalid fees and integer overflow", () => {
    for (const request of [
      { ...v0, priorityFeeLamports: 0n },
      { ...v1, microLamportsPerCU: 0n },
      { ...v1, version: 2 },
      { ...v0, computeUnitLimit: 0 },
      { ...v1, computeUnitLimit: 1.5 },
      { ...v1, computeUnitLimit: 1400001 },
      { ...v0, microLamportsPerCU: -1n },
      { ...v1, priorityFeeLamports: 1 },
      { ...v0, baseFeeLamports: null },
      { ...v0, maxPriorityFeeLamports: max + 1n },
      { ...v1, maxTransactionFeeLamports: -1n },
      { ...v0, microLamportsPerCU: max, computeUnitLimit: 1400000 },
      { ...v1, priorityFeeLamports: max },
    ])
      expect(() => planTransactionFees(request as TransactionFeeRequest)).toThrowError(expect.objectContaining({ name: "TransactionCompatibilityError" }));
  });
});
