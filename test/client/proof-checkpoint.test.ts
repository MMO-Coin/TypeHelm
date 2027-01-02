import { AccountRole, blockhash, compileTransaction, getAddressEncoder, getTransactionEncoder } from "@solana/kit";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CHECKPOINT_SPACE, closeCheckpointInstruction, getCheckpointAddress } from "../../src/proofs/checkpoint.js";
import { compactProof } from "../../src/proofs/compact.js";
import { decodeCompleteProof } from "../../src/proofs/encoding.js";
import { planCheckpointPublication, planCheckpointClaim, planProofExecution } from "../../src/proofs/planner.js";
import { buildTransactionMessage } from "../../src/transactions.js";
import { checkpointPair, observationOnly } from "../proof-checkpoint.js";
import { key, reference } from "../proof-f2.js";
import { capabilities, genesis, planningInput } from "../proof-planning.js";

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
  return { a, b, account, pub };
}

describe("shared checkpoint planning", () => {
  it.each([0, 1] as const)("pins the shared address and encodes fourteen market and nine observation siblings on v%i", async (version) => {
    const { a, b, account } = await fixture();
    const publish = (await planCheckpointPublication({ ...b, version }, policy)).selected!;
    expect(publish.cache).toBe(account.address);
    expect(publish.rentLamports).toBe(policy.rentLamports);
    expect(publish.request.instructions[0].data!.length).toBe(532);
    expect(Buffer.from(publish.request.instructions[0].data!.subarray(84))).toEqual(Buffer.concat(a.claim.proof.siblings.slice(9).map((h) => Buffer.from(h))));
    const first = (await planCheckpointClaim({ ...a, version }, account)).selected!;
    const second = (await planCheckpointClaim({ ...observationOnly(b), version }, account)).selected!;
    for (const step of [publish, first, second]) {
      const tx = compileTransaction(buildTransactionMessage(step.request, { blockhash: blockhash(genesis), lastValidBlockHeight: 555n }));
      expect(getTransactionEncoder().encode(tx).length).toBe(step.size.wireBytes);
      expect(step.version).toBe(version);
    }
    for (const step of [first, second]) {
      expect(step.rentLamports).toBe(0n);
      expect(step.preparation?.minContextSlot).toBe(155n);
      const ix = step.request.instructions[0];
      expect(ix.accounts![3]).toEqual({ address: account.address, role: AccountRole.READONLY });
      expect(ix.data!.length).toBe(336);
      expect(Buffer.from(ix.data!).readUInt32LE(44)).toBe(9);
    }
    const full = compactProof(b.claim.proof, b.claim.context);
    const compact = { ...b.claim, inputFormat: "F2" as const, proof: full };
    expect((await planCheckpointPublication({ ...b, claim: compact }, policy)).selected!.cache).toBe(first.cache);
    const short = { ...compact, proof: { ...full, siblings: full.siblings.slice(0, 9) } };
    expect(await getCheckpointAddress(short)).toBe(account.address);
    expect(await getCheckpointAddress(observationOnly(a).claim)).toBe(account.address);
    expect((await planCheckpointClaim({ ...b, version, claim: short }, account)).selected).toEqual(second);
    await expect(planProofExecution({ ...b, claim: short })).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    await expect(planCheckpointClaim({ ...b, claim: { ...short, proof: { ...short.proof, policyVersion: 42 } } }, account)).rejects.toMatchObject({
      code: "CONTEXT_MISMATCH",
    });
  });

  it("rejects forged or stale entries and pins the cleanup recipient", async () => {
    const { a, account } = await fixture();
    await expect(planCheckpointClaim(a, null)).rejects.toMatchObject({ code: "CONTEXT_UNAVAILABLE" });
    for (const change of [
      { programAddress: key(10) },
      { executable: true },
      { address: key(11) },
      { data: account.data.subarray(1) },
      { slot: 149n },
      { slot: 200n },
    ]) {
      await expect(planCheckpointClaim(a, { ...account, ...change })).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    }
    for (const index of [0, 8, 40, 105, 112]) {
      const data = Buffer.from(account.data);
      data[index] ^= 1;
      await expect(planCheckpointClaim(a, { ...account, data })).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    }
    await expect(closeCheckpointInstruction(policy.programAddress, account, key(3))).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    const close = await closeCheckpointInstruction(policy.programAddress, { ...account, slot: 200n }, key(3));
    expect(close.accounts![2].address).toBe(a.feePayer);
  });

  it("does not accept a different tree, policy, validity window, root or profile for the same observations", async () => {
    const { b, account } = await fixture();
    const short = observationOnly(b);
    const base = short.claim.context;
    for (const change of [
      { treeId: keyBytes(2) },
      { policyVersion: 7 },
      { validFromSlot: 101n },
      { validUntilSlot: 201n },
      { marketId: 1n },
      { checkpointSequence: 7n },
      { root: keyBytes(8) },
      { depth: 22 },
      { status: "revoked" as const },
    ]) {
      const context = { ...base, expected: { ...base.expected, ...change }, records: [{ ...base.records[0], ...change }] };
      await expect(planCheckpointClaim({ ...short, claim: { ...short.claim, context } }, account)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    }
    await expect(planCheckpointClaim({ ...short, claim: { ...short.claim, profile: "binary-v1" } }, account)).rejects.toThrow();
    await expect(planCheckpointClaim({ ...short, claim: { ...short.claim, claimed: true } }, account)).rejects.toThrow();
    const invalidVersion = structuredClone(short);
    Object.assign(invalidVersion.claim.context.records[0], { treeVersion: 2 });
    await expect(planCheckpointClaim(invalidVersion, account)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
  });

  it("requires a full publication path, the exact split and a checked subtree", async () => {
    const { a, account } = await fixture();
    await expect(planCheckpointPublication(observationOnly(a), policy)).rejects.toThrow();
    for (const depth of [8, 10, 14, 22, 24]) {
      const other = await planningInput(0, "utf8", decodeCompleteProof(reference(depth, 32).complete));
      await expect(planCheckpointPublication(other, policy)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
      await expect(planCheckpointClaim(observationOnly(other), account)).rejects.toThrow();
    }
    for (const n of [8, 10, 14, 22]) {
      const proof = { ...a.claim.proof, siblings: a.claim.proof.siblings.slice(0, n) };
      await expect(planCheckpointClaim({ ...a, claim: { ...a.claim, proof } }, account)).rejects.toThrow();
    }
    const siblings = a.claim.proof.siblings.map((hash, i) => (i === 22 ? keyBytes(29) : hash));
    const bad = { ...a, claim: { ...a.claim, proof: { ...a.claim.proof, siblings } } };
    await expect(planCheckpointPublication(bad, policy)).rejects.toThrow();
    await expect(planCheckpointClaim(bad, account)).rejects.toThrow();
    const lower = observationOnly(a);
    lower.claim.proof.siblings[0] = keyBytes(93);
    await expect(planCheckpointClaim(lower, account)).rejects.toThrow();
  });

  it("keeps publication separate and enforces transaction, rent and signer limits", async () => {
    const { a, account } = await fixture();
    await expect(planCheckpointPublication(a, { ...policy, maxRentLamports: 0n })).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
    await expect(planCheckpointPublication(a, { ...policy, programAddress: key(15) })).rejects.toThrow();
    await expect(planCheckpointPublication({ ...a, before: [{ programAddress: key(15) }] }, policy)).rejects.toThrow();
    await expect(planCheckpointClaim({ ...a, format: "F1" }, account)).rejects.toThrow();
    const before = [{ programAddress: key(20), accounts: [{ address: account.address, role: AccountRole.WRITABLE }] }];
    for (const [change, reason] of [
      [{ before }, "INVALID_RESOURCE_CONFIG"],
      [{ maxWireBytes: 300 }, "TRANSACTION_TOO_LARGE"],
      [{ localSigners: [] }, "MISSING_REQUIRED_SIGNER"],
      [{ v0: { capabilities: capabilities(0, { cluster: "unknown" }) } }, "CLUSTER_VERSION_UNSUPPORTED"],
      [{ expectedGenesisHash: key(97) }, "CLUSTER_MISMATCH"],
      [{ maxTransactionFeeLamports: 5000n }, "FEE_UNAVAILABLE"],
      [{ v0: { ...a.v0, baseFeeLamports: 5001n }, maxTransactionFeeLamports: 5000n }, "FEE_CAP_EXCEEDED"],
    ] as const) {
      expect(await planCheckpointClaim({ ...a, version: 0, ...change }, account)).toMatchObject({ status: "blocked", failures: [{ reason }] });
    }
    const sponsor = key(66);
    const request = {
      ...a,
      feePayer: sponsor,
      localSigners: [a.feePayer, sponsor],
      before: [{ programAddress: key(17) }],
      after: [{ programAddress: key(18) }],
    };
    const pending = planCheckpointClaim(request, account);
    account.data.fill(0);
    const step = (await pending).selected!;
    expect(step.size.signatureCount).toBe(2);
    expect(step.request.instructions.map((i) => i.programAddress)).toEqual([key(17), policy.programAddress, key(18)]);
  });
});

function keyBytes(n: number) {
  return new Uint8Array(32).fill(n);
}
