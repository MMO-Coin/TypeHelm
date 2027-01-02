import { describe, it, expect } from "vitest";
import { deriveBusinessOperationId, type BusinessOperation } from "../../src/execution/operation.js";
import { deriveExecutionId } from "../../src/execution/identity.js";
import { refund, refundId, payment } from "../fixtures/production/operations.js";
import { key } from "../proof-f2.js";

describe("business operation identity", () => {
  it("pins the v1 tuple and snapshots before hashing", async () => {
    const input = { ...refund };
    const id = deriveBusinessOperationId(input);
    input.nonce++;
    expect(await id).toBe(refundId);
    expect(await deriveBusinessOperationId(input)).not.toBe(refundId);
    const { nonce, action, ...scope } = refund;
    const reordered = { action, nonce, ...scope };
    expect(await deriveBusinessOperationId(reordered)).toBe(refundId);
  });

  it.each([
    { genesisHash: key(5) },
    { programAddress: key(8) },
    { scope: key(7) },
    { subject: key(12) },
    { action: "rebate" },
    { nonce: 9007199254740992n },
    { nonce: 0n },
    { nonce: (1n << 64n) - 1n },
  ])("separates independent scopes and economic actions %o", async (change) => {
    expect(await deriveBusinessOperationId({ ...refund, ...change })).not.toBe(refundId);
  });

  it("keeps one operation across different approvals and transport choices", async () => {
    const id = await deriveBusinessOperationId(refund);
    const { intent, attempt } = await payment(id);
    const changed = { ...refund, beneficiary: key(9), feePayer: key(5), priorityFee: 10n, version: 1, format: "F2", blockhash: key(8) };
    expect(await deriveBusinessOperationId(changed)).toBe(id);
    for (const change of [
      { feePayer: key(5) },
      { beneficiary: key(9) },
      { authorityGeneration: 2n },
      { policy: { ...intent.policy, maxPriorityFeeLamports: 501n } },
    ]) {
      expect(await deriveExecutionId({ ...intent, ...change })).not.toBe(attempt.executionId);
    }
    expect((await payment(id, 2, 1)).attempt.executionId).toBe(attempt.executionId);
  });

  it.each([
    { scope: "" },
    { subject: "invalid" },
    { genesisHash: "?" },
    { programAddress: "x" },
    { beneficiary: "x" },
    { nonce: 1 },
    { nonce: -1n },
    { nonce: 1n << 64n },
    { action: "" },
    { action: "Refund" },
    { action: "refund " },
    { action: "a--b" },
    { action: "x".repeat(65) },
  ])("rejects invalid or ambiguous identity fields %o", async (change) => {
    await expect(deriveBusinessOperationId({ ...refund, ...change } as BusinessOperation)).rejects.toMatchObject({ code: "INVALID_OPERATION" });
  });
});
