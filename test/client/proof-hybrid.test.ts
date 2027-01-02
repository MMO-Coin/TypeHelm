import { AccountRole, getAddressEncoder } from "@solana/kit";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CHECKPOINT_SPACE } from "../../src/proofs/checkpoint.js";
import { compactProof } from "../../src/proofs/compact.js";
import { decodeCompleteProof } from "../../src/proofs/encoding.js";
import { planCheckpointPublication, planHybridProofExecution, planProofExecution } from "../../src/proofs/planner.js";
import { checkpointPair, observationOnly } from "../proof-checkpoint.js";
import { key, reference } from "../proof-f2.js";
import { capabilities, planningInput } from "../proof-planning.js";

const policy = { programAddress: key(100), rentLamports: 1800000n, maxRentLamports: 1800000n };
async function fixture() {
  const [a, b] = await checkpointPair();
  const pub = (await planCheckpointPublication(a, policy)).selected!;
  const ix = pub.request.instructions[0];
  const data = Buffer.alloc(CHECKPOINT_SPACE);
  createHash("sha256").update("account:SharedCheckpoint").digest().copy(data, 0, 0, 8);
  data.set(ix.data!.subarray(8, 72), 8);
  data.set(getAddressEncoder().encode(a.feePayer), 72);
  data.writeBigUInt64LE(150n, 104);
  data.writeBigUInt64LE(200n, 112);
  const account = { address: pub.cache, programAddress: a.claim.programAddress, executable: false, data, slot: 155n };
  return { a, b, account };
}

const temporary = { programAddress: key(100), nonce: 1n, expiresAtSlot: 190n, rentLamports: 50000000n, maxRentLamports: 50000000n, maxTransactions: 80 };
const incremental = { ...temporary, rentLamports: 30000000n, maxSiblingsPerStep: 16 };
const sessions = { temporary, incremental };
const large = () => planningInput(0, "utf8", decodeCompleteProof(reference(64, 4096).complete));

describe("hybrid proof planning", () => {
  it.each([
    [0, "prepare", 0, "F1"],
    [5, "fixed", 0, "F2"],
    [5, "prepare", 1, "F1"],
  ] as const)("keeps the direct planner result with %i extra accounts in %s mode", async (extra, mode, version, format) => {
    const request = { ...(await planningInput(extra)), mode };
    const result = await planHybridProofExecution(request, sessions);
    expect(result.selected).toMatchObject({ route: "direct", version, format, rentLamports: 0n, transactionCount: 1 });
    expect(result.selected?.plan).toEqual((await planProofExecution(request)).selected);
    expect(result.candidates.every((c) => c.route === "direct" && !("plan" in c))).toBe(true);
  });

  it("uses fee comparisons only for complete quotes and preserves version and format pins", async () => {
    const input = await planningInput(0);
    const quoted = { ...input, v0: { ...input.v0, baseFeeLamports: 6000n }, v1: { ...input.v1, baseFeeLamports: 5000n } };
    expect((await planHybridProofExecution(quoted)).selected).toMatchObject({ version: 1, totalFeeLamports: 5000n });
    expect((await planHybridProofExecution({ ...quoted, v1: input.v1 })).selected).toMatchObject({ version: 0 });
    expect((await planHybridProofExecution({ ...quoted, version: 0, format: "F2" })).selected).toMatchObject({ version: 0, format: "F2" });
    expect(
      (await planHybridProofExecution(input, { ...sessions, maxTotalFeeLamports: 6000n })).candidates.every(
        (c) => !c.eligible && c.reason === "FEE_UNAVAILABLE",
      ),
    ).toBe(true);
    expect((await planHybridProofExecution({ ...quoted, maxTransactionFeeLamports: 4999n }, { maxTotalFeeLamports: 6000n })).status).toBe("blocked");
  });

  it("keeps the frozen F1 verifier independent of cache and session support", async () => {
    const input = await planningInput(0);
    const { authority, programAddress, proof, context } = input.claim;
    const claim = { verifier: "f1" as const, claimed: false, authority, programAddress, proof, root: context.expected.root };
    const request = { ...input, claim, mode: "fixed" as const };
    expect((await planHybridProofExecution(request, sessions)).selected).toMatchObject({ route: "direct", format: "F1", totalWireBytes: 1086 });
    expect((await planHybridProofExecution({ ...request, maxWireBytes: 900 }, sessions)).status).toBe("blocked");
  });

  it("compares a full F2 path and a short path with the same authenticated read", async () => {
    const { b, account } = await fixture();
    const claim = { ...b.claim, inputFormat: "F2" as const, proof: compactProof(b.claim.proof, b.claim.context) };
    for (const input of [{ ...b, claim }, observationOnly(b)]) {
      const { selected } = await planHybridProofExecution(input, { ...sessions, checkpoint: account });
      expect(selected).toMatchObject({
        route: "checkpoint",
        version: 0,
        transactionCount: 1,
        rentLamports: 0n,
        maxSiblingsPerInstruction: 9,
        plan: { cache: account.address, preparation: { minContextSlot: 155n } },
      });
    }
    expect((await planHybridProofExecution({ ...b, format: "F1" }, { checkpoint: account })).selected?.route).toBe("direct");
  });

  it("falls back on an explicit miss only with the complete proof", async () => {
    const { a } = await fixture();
    const options = { ...sessions, checkpoint: null };
    expect((await planHybridProofExecution(a, options)).selected?.route).toBe("direct");
    const miss = await planHybridProofExecution(observationOnly(a), options);
    expect(miss).toMatchObject({ status: "blocked", selected: null });
    expect(miss.candidates.every((c) => !c.eligible && c.reason === "CHECKPOINT_UNAVAILABLE")).toBe(true);
    const nine = await planningInput(0, "utf8", decodeCompleteProof(reference(9, 32).complete));
    expect((await planHybridProofExecution(nine, options)).selected?.route).toBe("direct");
  });

  it("rejects a corrupt or stale hit even when direct execution fits and prevents privilege promotion", async () => {
    const { b, account } = await fixture();
    for (const checkpoint of [
      { ...account, slot: 200n },
      { ...account, programAddress: key(90) },
      { ...account, data: Buffer.alloc(CHECKPOINT_SPACE) },
    ]) {
      await expect(planHybridProofExecution(b, { ...sessions, checkpoint })).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    }
    const before = [{ programAddress: key(91), accounts: [{ address: account.address, role: AccountRole.WRITABLE }] }];
    expect((await planHybridProofExecution({ ...b, before }, { ...sessions, checkpoint: account })).status).toBe("blocked");
  });

  it("bounds work even on fitting packets and carries the newest slot through every session step", async () => {
    const { a, account } = await fixture();
    const limits = { checkpoint: account, maxSiblingsPerInstruction: 8 };
    expect((await planHybridProofExecution(a, limits)).status).toBe("blocked");
    const { selected } = await planHybridProofExecution(a, { ...sessions, ...limits });
    if (selected?.route !== "incremental") throw new Error("Expected incremental plan");
    expect(selected.plan.advances.map((s) => s.count)).toEqual([8, 8, 7]);
    expect(selected.maxSiblingsPerInstruction).toBe(8);
    for (const step of [selected.plan.open, ...selected.plan.writes, ...selected.plan.advances, selected.plan.finish, selected.plan.cancel])
      expect(step.preparation?.minContextSlot).toBe(155n);
    expect((await planHybridProofExecution(observationOnly(a), { ...sessions, ...limits })).status).toBe("blocked");
  });

  it("compares both session types on both transports only when funded", async () => {
    const request = await large();
    expect((await planHybridProofExecution(request)).status).toBe("blocked");
    const { selected, candidates } = await planHybridProofExecution(request, sessions);
    expect(selected).toMatchObject({ route: "temporary", version: 1, transactionCount: 4, rentLamports: temporary.rentLamports, totalFeeLamports: null });
    expect(candidates.filter((c) => c.eligible)).toHaveLength(4);
    expect((await planHybridProofExecution({ ...request, version: 0 }, sessions)).selected).toMatchObject({ route: "temporary", version: 0 });
    for (const format of ["F1", "F2"] as const) expect((await planHybridProofExecution({ ...request, format }, sessions)).status).toBe("blocked");
    const cheaper = await planHybridProofExecution(request, { ...sessions, temporary: { ...temporary, maxRentLamports: 1n } });
    expect(cheaper.selected).toMatchObject({ route: "incremental", transactionCount: 14, rentLamports: incremental.rentLamports });
  });

  it("prefers less locked rent for equal transaction counts and fees", async () => {
    const input = await planningInput(0, "utf8", decodeCompleteProof(reference(10, 256).complete));
    const request = { ...input, version: 0 as const, mode: "fixed" as const, maxWireBytes: 740, v0: { ...input.v0, baseFeeLamports: 5000n } };
    const { selected, candidates } = await planHybridProofExecution(request, sessions);
    expect(candidates.filter((c) => c.eligible)).toMatchObject([
      { route: "temporary", transactionCount: 4, totalFeeLamports: 20000n },
      { route: "incremental", transactionCount: 4, totalFeeLamports: 20000n },
    ]);
    expect(selected?.route).toBe("incremental");
    const other = await planHybridProofExecution(request, { ...sessions, temporary: { ...temporary, rentLamports: 20000000n } });
    expect(other.selected?.route).toBe("temporary");
  });

  it("checks aggregate fees and transaction limits across all steps excluding cancellation", async () => {
    const input = await large();
    const request = { ...input, version: 1 as const, v1: { ...input.v1, baseFeeLamports: 5000n } };
    const options = { ...sessions, maxTotalFeeLamports: 20000n, maxTransactions: 4 };
    expect((await planHybridProofExecution(request, options)).selected).toMatchObject({ transactionCount: 4, totalFeeLamports: 20000n });
    for (const limits of [{ maxTotalFeeLamports: 19999n }, { maxTransactions: 3 }, { maxTransactions: 1 }]) {
      expect((await planHybridProofExecution(request, { ...options, ...limits })).status).toBe("blocked");
    }
    const batch = { ...request, before: [{ programAddress: key(93) }], after: [{ programAddress: key(94) }] };
    expect((await planHybridProofExecution(batch, options)).status).toBe("blocked");
    const { selected } = await planHybridProofExecution(batch, { ...options, temporary: { ...temporary, stagingBaseFeeLamports: 5000n } });
    if (selected?.route !== "temporary") throw new Error("Expected temporary plan");
    expect(selected.plan.open.request.instructions).toHaveLength(1);
    expect(selected.plan.finish.request.instructions.map((ix) => ix.programAddress)).toEqual([key(93), input.claim.programAddress, key(94)]);
  });

  it("blocks incompatible versions and signers before any funded route", async () => {
    const input = await large();
    for (const override of [{ localSigners: [] }, { v0: { capabilities: capabilities(0, { genesisHash: key(87) }) } }, { v0: undefined }]) {
      const plan = await planHybridProofExecution({ ...input, version: 0, ...override }, sessions);
      expect(plan.status).toBe("blocked");
      expect(plan.candidates.every((c) => c.route === "direct")).toBe(true);
    }
    await expect(planHybridProofExecution({ ...input, claim: { ...input.claim, claimed: true } }, sessions)).rejects.toMatchObject({
      code: "CONTEXT_MISMATCH",
    });
    for (const invalid of [{ maxTransactions: 0 }, { maxSiblingsPerInstruction: 65 }, { maxTotalFeeLamports: -1n }]) {
      await expect(planHybridProofExecution(input, { ...sessions, ...invalid })).rejects.toThrow();
    }
  });

  it("snapshots all inputs before asynchronous account derivation", async () => {
    const { a, account } = await fixture();
    const options = { checkpoint: account, maxSiblingsPerInstruction: 9 };
    const pending = planHybridProofExecution(a, options);
    options.maxSiblingsPerInstruction = 1;
    account.data.fill(0);
    a.localSigners.length = 0;
    expect((await pending).selected?.route).toBe("checkpoint");
  });
});
