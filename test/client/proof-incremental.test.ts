import { blockhash, compileTransaction, getTransactionEncoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { decodeCompactProof, decodeCompleteProof } from "../../src/proofs/encoding.js";
import { verificationSpace } from "../../src/proofs/incremental.js";
import { planIncrementalProofExecution, planProofExecution } from "../../src/proofs/planner.js";
import { buildTransactionMessage } from "../../src/transactions.js";
import { compactStandard, key, reference } from "../proof-f2.js";
import { capabilities, genesis, planningInput } from "../proof-planning.js";

const options = {
  programAddress: key(100),
  nonce: 1n,
  expiresAtSlot: 190n,
  rentLamports: 10000000n,
  maxRentLamports: 10000000n,
  maxTransactions: 80,
  maxSiblingsPerStep: 8,
};
const large = () => planningInput(0, "utf8", decodeCompleteProof(reference(64, 4096).complete));

describe("incremental proof planner", () => {
  it.each([0, 1] as const)("measures each v%i packet and folds the exact path in bounded steps", async (version) => {
    const input = await large();
    const request = { ...input, version };
    const { selected: plan } = await planIncrementalProofExecution(request, options);
    expect(plan).toMatchObject({ version, depth: 64, space: 4329, transactionCount: 18, totalFeeLamports: null });
    expect(plan!.writes).toHaveLength(8);
    expect(plan!.advances.map((a) => [a.cursor, a.count])).toEqual(Array.from({ length: 8 }, (_, i) => [i * 8, 8]));
    expect(plan!.root).toEqual(input.claim.context.expected.root);
    const path = Buffer.concat(plan!.advances.map((a) => Buffer.from(a.request.instructions[0].data!.subarray(48))));
    expect(path).toEqual(Buffer.concat(input.claim.proof.siblings.map((b) => Buffer.from(b))));
    for (const step of [plan!.open, ...plan!.writes, ...plan!.advances, plan!.finish, plan!.cancel]) {
      const tx = compileTransaction(buildTransactionMessage(step.request, { blockhash: blockhash(genesis), lastValidBlockHeight: 500n }));
      expect(step.preparation?.minContextSlot).toBe(150n);
      expect(step.size.version).toBe(version);
      expect(getTransactionEncoder().encode(tx).length).toBe(step.size.wireBytes);
      expect(step.size.fits).toBe(true);
    }
  });
  it("reconstructs F2, preserves direct planning and separates sessions by path partition or nonce", async () => {
    const input = await planningInput(0);
    const claim = { ...input.claim, inputFormat: "F2" as const, proof: decodeCompactProof(compactStandard) };
    const plan = (await planIncrementalProofExecution(input, options)).selected!;
    const compact = (await planIncrementalProofExecution({ ...input, claim }, options)).selected!;
    expect(compact.progress).toBe(plan.progress);
    expect(compact.advances).toEqual(plan.advances);
    expect(plan.advances.map((a) => a.count)).toEqual([8, 8, 7]);
    expect(plan.space).toBe(265);
    for (const policy of [{ nonce: 2n }, { maxSiblingsPerStep: 4 }]) {
      expect((await planIncrementalProofExecution(input, { ...options, ...policy })).selected!.progress).not.toBe(plan.progress);
    }
    expect((await planProofExecution(input)).status).toBe("planned");
    expect(() => verificationSpace(4097)).toThrow();
  });
  it("handles one sibling and exact wire ceilings without dropping the final batch", async () => {
    const input = await planningInput(0, "utf8", decodeCompleteProof(reference(1, 32).complete));
    const plan = (await planIncrementalProofExecution(input, options)).selected!;
    expect(plan.transactionCount).toBe(4);
    expect(plan.advances[0]).toMatchObject({ cursor: 0, count: 1 });
    const maxWireBytes = plan.open.size.wireBytes;
    const bounded = await planIncrementalProofExecution(
      { ...(await large()), version: 0, maxWireBytes },
      { ...options, maxSiblingsPerStep: 16, maxTransactions: 150 },
    );
    expect(bounded.selected!.advances[0].count).toBeLessThan(16);
    expect(bounded.selected!.writes[0].size.remainingBytes).toBe(0);
    expect(await planIncrementalProofExecution({ ...input, version: 0, maxWireBytes: maxWireBytes - 1 }, options)).toMatchObject({
      status: "blocked",
      failures: [{ reason: "TRANSACTION_TOO_LARGE" }],
    });
    const after = [{ programAddress: key(30), data: new Uint8Array(1000) }];
    expect((await planIncrementalProofExecution({ ...input, version: 0, after }, options)).status).toBe("blocked");
  });
  it("checks rent, total and per-step fees, signer and transport eligibility", async () => {
    const input = await planningInput(0);
    const request = { ...input, version: 1 as const, v1: { ...input.v1, baseFeeLamports: 5000n, priorityFeeLamports: 100n } };
    const plan = await planIncrementalProofExecution(request, { ...options, maxTotalFeeLamports: 30600n });
    expect(plan.selected).toMatchObject({ transactionCount: 6, totalFeeLamports: 30600n });
    for (const [change, policy, reason] of [
      [{}, { maxTotalFeeLamports: 30599n }, "FEE_CAP_EXCEEDED"],
      [{ v1: input.v1 }, { maxTotalFeeLamports: 50000n }, "FEE_UNAVAILABLE"],
      [{ maxTransactionFeeLamports: 5099n }, {}, "FEE_CAP_EXCEEDED"],
      [{}, { maxRentLamports: 1n }, "FEE_CAP_EXCEEDED"],
      [{}, { maxTransactions: 5 }, "TRANSACTION_COUNT_EXCEEDED"],
      [{}, { maxSiblingsPerStep: 0 }, "INVALID_TRANSACTION_LIMIT"],
      [{}, { maxSiblingsPerStep: 17 }, "INVALID_TRANSACTION_LIMIT"],
      [{ v1: undefined }, {}, "CAPABILITIES_UNAVAILABLE"],
      [{ localSigners: [] }, {}, "MISSING_REQUIRED_SIGNER"],
      [{ expectedGenesisHash: key(54) }, {}, "CLUSTER_MISMATCH"],
      [{ v1: { ...input.v1, capabilities: capabilities(1, { cluster: "unknown" }) } }, {}, "CLUSTER_VERSION_UNSUPPORTED"],
    ] as const) {
      expect(await planIncrementalProofExecution({ ...request, ...change }, { ...options, ...policy })).toMatchObject({
        status: "blocked",
        failures: [{ reason }],
      });
    }
  });
  it("rejects stale evidence, pinned direct formats, mismatched programs and invalid proofs", async () => {
    const input = await planningInput(0);
    for (const change of [{ expiresAtSlot: 150n }, { expiresAtSlot: 201n }, { programAddress: key(8) }, { nonce: -1n }]) {
      await expect(planIncrementalProofExecution(input, { ...options, ...change })).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    }
    await expect(planIncrementalProofExecution({ ...input, format: "F2" }, options)).rejects.toMatchObject({ code: "INVALID_PROOF_FORMAT" });
    const policy = { ...options };
    const pending = planIncrementalProofExecution(input, policy);
    policy.nonce = 5n;
    input.claim.context.expected.root[0] ^= 1;
    expect((await pending).selected!.nonce).toBe(1n);
    await expect(planIncrementalProofExecution(input, options)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
  });
});
