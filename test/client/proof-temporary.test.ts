import { AccountRole, blockhash, compileTransaction, getTransactionEncoder } from "@solana/kit";
import { describe, it, expect } from "vitest";
import { decodeCompactProof, decodeCompleteProof } from "../../src/proofs/encoding.js";
import { planProofExecution, type ProofExecutionRequest } from "../../src/proofs/planner.js";
import { buildTransactionMessage } from "../../src/transactions.js";
import { key, reference } from "../proof-f2.js";
import { genesis, planningInput } from "../proof-planning.js";

const max = reference(64, 4096);
const large = () => planningInput(0, "utf8", decodeCompleteProof(max.complete));
const options = { programAddress: key(100), nonce: 27n, expiresAtSlot: 195n, rentLamports: 50000000n, maxRentLamports: 50000000n, maxTransactions: 20 };
async function upload(input: ProofExecutionRequest, policy = options) {
  const result = await planProofExecution(input, policy);
  if (result.status !== "temporary") throw new Error("Expected temporary plan");
  return result.temporary;
}

describe("temporary proof policy", () => {
  it("requires opt-in, keeps direct priority and honors pinned formats and verifiers", async () => {
    const small = await planningInput();
    expect(await planProofExecution(small, options)).toEqual(await planProofExecution(small));
    const input = await large();
    expect((await planProofExecution(input)).status).toBe("blocked");
    expect((await planProofExecution({ ...input, format: "F2" }, options)).status).toBe("blocked");
    const claim = { ...input.claim, verifier: "f1" as const, profile: "utf8" as const, root: input.claim.context.expected.root };
    expect((await planProofExecution({ ...input, claim }, options)).status).toBe("blocked");
    expect((await upload(input)).version).toBe(1);
    expect((await upload({ ...input, maxWireBytes: 900 })).version).toBe(0);
  });
  it.each([0, 1] as const)("measures every v%i step and rebuilds the full proof from F2", async (version) => {
    const input = await large();
    const claim = { ...input.claim, inputFormat: "F2" as const, proof: decodeCompactProof(max.compact) };
    const sponsor = key(10);
    const plan = await upload({ ...input, version, claim, feePayer: sponsor, localSigners: [sponsor, claim.authority] });
    expect(plan.transactionCount).toBe(plan.writes.length + 2);
    expect(plan.totalFeeLamports).toBeNull();
    expect(plan.writes[0].size.remainingBytes).toBe(0);
    const bytes = Buffer.concat(plan.writes.map((w) => Buffer.from(w.request.instructions[0].data!.subarray(16))));
    expect(bytes).toEqual(max.complete);
    for (const step of [plan.open, ...plan.writes, plan.finish, plan.cancel]) {
      expect(step.preparation?.minContextSlot).toBe(150n);
      const tx = compileTransaction(buildTransactionMessage(step.request, { blockhash: blockhash(genesis), lastValidBlockHeight: 500n }));
      expect(getTransactionEncoder().encode(tx).length).toBe(step.size.wireBytes);
      expect(step.size.fits).toBe(true);
      expect(step.request.version).toBe(version);
    }
  });
  it("keeps the entire final batch and uses separate base fees for staging", async () => {
    const input = await large();
    const extra = key(77);
    const before = [{ programAddress: key(78), accounts: [{ address: extra, role: AccountRole.READONLY_SIGNER }] }];
    const after = [{ programAddress: key(79) }];
    const request = {
      ...input,
      before,
      after,
      localSigners: [...input.localSigners, extra],
      version: 1 as const,
      v1: { ...input.v1, baseFeeLamports: 10000n, priorityFeeLamports: 100n },
      maxTransactionFeeLamports: 10100n,
    };
    expect(await planProofExecution(request, options)).toMatchObject({ status: "blocked", temporaryFailures: [{ reason: "FEE_UNAVAILABLE" }] });
    const policy = { ...options, stagingBaseFeeLamports: 5000n, maxTotalFeeLamports: 25400n };
    const plan = await upload(request, policy);
    expect(plan.totalFeeLamports).toBe(25400n);
    expect(plan.open.request.instructions).toHaveLength(1);
    expect(plan.finish.request.instructions.map((i) => i.programAddress)).toEqual([key(78), input.claim.programAddress, key(79)]);
    expect(await planProofExecution(request, { ...policy, maxTotalFeeLamports: 25399n })).toMatchObject({
      status: "blocked",
      temporaryFailures: [{ reason: "FEE_CAP_EXCEEDED" }],
    });
  });
  it("does not turn unsupported transports, invalid proofs or stale contexts into uploads", async () => {
    const input = await large();
    expect((await planProofExecution({ ...input, expectedGenesisHash: key(42) }, options)).status).toBe("blocked");
    expect((await planProofExecution({ ...input, localSigners: [] }, options)).status).toBe("blocked");
    for (const invalid of [{ programAddress: key(55) }, { expiresAtSlot: 201n }, { expiresAtSlot: 150n }, { nonce: -1n }]) {
      await expect(planProofExecution(input, { ...options, ...invalid })).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    }
    input.claim.context.expected.root[0] ^= 1;
    await expect(planProofExecution(input, options)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
  });
  it("bounds rent, success fees, per-step fees, packet size and transaction count", async () => {
    const input = { ...(await large()), version: 0 as const };
    for (const [overrides, policy, reason] of [
      [{}, { maxRentLamports: 2n }, "FEE_CAP_EXCEEDED"],
      [{}, { maxTransactions: 3 }, "TRANSACTION_COUNT_EXCEEDED"],
      [{}, { maxTotalFeeLamports: 10000n }, "FEE_UNAVAILABLE"],
      [{ maxWireBytes: 200 }, {}, "TRANSACTION_TOO_LARGE"],
      [{ maxTransactionFeeLamports: 50n, v0: { ...input.v0, baseFeeLamports: 51n } }, {}, "FEE_CAP_EXCEEDED"],
      [{ after: [{ programAddress: key(91), data: new Uint8Array(1100) }] }, {}, "TRANSACTION_TOO_LARGE"],
    ] as const) {
      expect(await planProofExecution({ ...input, ...overrides }, { ...options, ...policy })).toMatchObject({
        status: "blocked",
        temporaryFailures: [{ reason }],
      });
    }
  });
});
