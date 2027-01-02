import { AccountRole, getAddressEncoder, type Instruction } from "@solana/kit";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApprovalPlan } from "../../src/authorization/approvals.js";
import type { ApprovalOperation, ApprovalPolicy } from "../../src/authorization/types.js";
import { deriveExecutionId } from "../../src/execution/identity.js";
import { estimateTransactionSize } from "../../src/transactions/size.js";
import { key } from "../proof-f2.js";

const members = Array.from({ length: 9 }, (_, i) => key(i + 1));
const policy: ApprovalPolicy = {
  programAddress: key(10),
  admin: key(11),
  genesisHash: key(12),
  profile: "development",
  members: members.slice(0, 5),
  version: 2n,
  authorityGeneration: 3n,
  delaySlots: 5n,
};
const op = { action: "credit", nonce: 17n, expiresAtSlot: 123n, beneficiary: key(13), amount: 9007199254740993n } as const;
const sponsor = key(14);
const council: ApprovalPolicy = { ...policy, profile: "council", members: members.slice(0, 3), delaySlots: 0n };
const governance: ApprovalPolicy = { ...policy, profile: "governance", members };

describe("authorization plan", () => {
  it("binds the exact execute payload, addresses and fixed roles independently of the relayer", async () => {
    const p = await createApprovalPlan(policy, op);
    const ix = p.execute();
    expect(ix.accounts).toEqual([
      { address: p.policyAddress, role: AccountRole.WRITABLE },
      { address: p.proposalAddress, role: AccountRole.WRITABLE },
      { address: op.beneficiary, role: AccountRole.READONLY },
    ]);
    const encode = getAddressEncoder();
    const args = Buffer.alloc(57);
    args.writeBigUInt64LE(op.nonce);
    args.writeBigUInt64LE(op.expiresAtSlot, 8);
    args.set(encode.encode(op.beneficiary), 17);
    args.writeBigUInt64LE(op.amount, 49);
    const digest = createHash("sha256").update("typehelm:execute:v1");
    for (const a of [policy.programAddress, p.policyAddress, p.proposalAddress]) digest.update(Buffer.from(encode.encode(a)));
    expect(p.digest).toEqual(digest.update("wwr").update(args).digest("hex"));
    expect(Buffer.from(ix.data!.slice(8))).toEqual(args);
    for (const funder of [sponsor, key(39)]) {
      const approval = p.approve(members[0], funder);
      expect(Buffer.from(approval.data!.slice(8)).toString("hex")).toBe(p.digest);
      expect(approval.accounts![4]).toEqual({ address: funder, role: AccountRole.WRITABLE_SIGNER });
    }
  });

  it("changes the commitment for every independent scope and operation change", async () => {
    const plans = await Promise.all(
      [
        policy,
        { ...policy, admin: key(20) },
        { ...policy, programAddress: key(21) },
        { ...policy, version: 3n },
        { ...policy, authorityGeneration: 4n },
        { ...policy, genesisHash: key(22) },
        { ...policy, delaySlots: 6n },
        { ...policy, members: [...policy.members].reverse() },
        governance,
      ].map((p) => createApprovalPlan(p, op)),
    );
    expect(new Set(plans.map((p) => p.policyAddress)).size).toBe(plans.length);
    const variants = await Promise.all(
      [
        { ...op, beneficiary: key(23) },
        { ...op, amount: op.amount - 1n },
        { ...op, expiresAtSlot: 124n },
        { ...op, nonce: 18n },
      ].map((o) => createApprovalPlan(policy, o)),
    );
    expect(new Set([...plans, ...variants].map((p) => p.digest)).size).toBe(plans.length + variants.length);
    expect(variants[0].proposalAddress).toBe(plans[0].proposalAddress);
    expect(variants[3].proposalAddress).not.toBe(plans[0].proposalAddress);
    expect(variants[3].receiptAddress(members[0])).not.toBe(plans[0].receiptAddress(members[0]));
  });

  it("does not grant sponsor, administrator or proposer any implicit votes", async () => {
    const p = await createApprovalPlan(policy, op);
    for (const other of [policy.admin, sponsor, key(77)]) {
      expect(() => p.propose(other, sponsor)).toThrow();
      expect(() => p.approve(other, sponsor)).toThrow();
    }
    expect(new Set(policy.members.map(p.receiptAddress)).size).toBe(5);
    expect(p.propose(members[0], sponsor).accounts).toHaveLength(5);
    expect(p.approve(members[0], sponsor).accounts![3].address).toBe(p.receiptAddress(members[0]));
  });

  it("rejects invalid rosters, profile substitutions, missing governance delay and unsigned overflows", async () => {
    const sparse = policy.members.slice();
    delete sparse[1];
    for (const invalid of [
      { members: [] },
      { members: sparse },
      { members: [members[1], ...policy.members.slice(1)] },
      { profile: "unknown" },
      { genesisHash: "invalid" },
      { version: -1n },
      { authorityGeneration: 1n << 64n },
      { delaySlots: -1n },
      { ...governance, delaySlots: 0n },
    ])
      await expect(createApprovalPlan({ ...policy, ...invalid } as ApprovalPolicy, op)).rejects.toMatchObject({ code: "INVALID_POLICY" });
    for (const invalid of [
      { nonce: -1n },
      { expiresAtSlot: 5n },
      { amount: 0n },
      { amount: 1n << 64n },
      { beneficiary: "invalid" },
      { action: "pause", amount: 0n },
    ])
      await expect(createApprovalPlan(policy, { ...op, ...invalid } as ApprovalOperation)).rejects.toMatchObject({ code: "INVALID_OPERATION" });
    await expect(createApprovalPlan(council, op)).rejects.toMatchObject({ code: "INVALID_OPERATION" });
    expect((await createApprovalPlan(council, { ...op, action: "pause", amount: 0n })).threshold).toBe(2);
  });

  it("takes a snapshot before derivation and gives each signer fresh instruction bytes", async () => {
    const input = { ...policy, members: policy.members.slice() },
      operation = { ...op, amount: 7n };
    const pending = createApprovalPlan(input, operation);
    input.members.reverse();
    operation.amount = 8n;
    const p = await pending;
    const again = await createApprovalPlan(policy, { ...op, amount: 7n });
    expect(p.digest).toBe(again.digest);
    const corrupted = p.execute();
    Reflect.set(corrupted.data!, 9, 98);
    Reflect.set(corrupted.accounts![2], "role", AccountRole.WRITABLE);
    expect(p.execute()).toEqual(again.execute());
  });

  it.each([0, 1] as const)("fits each 5-of-9 packet on v%i without collecting all signatures on the final packet", async (version) => {
    const plan = await createApprovalPlan(governance, op);
    const size = (ix: Instruction) =>
      estimateTransactionSize({ version, feePayer: sponsor, instructions: [ix], computeUnitLimit: 500000, loadedAccountsDataSizeLimit: 8000000 });
    for (const ix of [plan.createPolicy(), plan.propose(members[0], sponsor), ...members.map((m) => plan.approve(m, sponsor))]) {
      expect(size(ix)).toMatchObject({ fits: true, signatureCount: 2 });
    }
    expect(size(plan.execute())).toMatchObject({ fits: true, signatureCount: 1 });
  });

  it("keeps member votes and execution distinct under the P2 execution identity", async () => {
    const plan = await createApprovalPlan(policy, op);
    const id = (ix: Instruction) =>
      deriveExecutionId({
        kind: "transaction",
        operationId: plan.digest,
        genesisHash: policy.genesisHash,
        beneficiary: op.beneficiary,
        authorityGeneration: policy.authorityGeneration,
        authority: plan.policyAddress,
        programAddress: policy.programAddress,
        instructions: [ix],
        feePayer: sponsor,
        policy: {
          version: 1,
          maxPriorityFeeLamports: 0n,
          maxTotalFeeLamports: 100000n,
          maxRentLamports: 10000000n,
          maxTipLamports: 0n,
          maxTransactions: 1,
          maxAttempts: 1,
        },
      });
    const ids = await Promise.all([plan.propose(members[0], sponsor), ...policy.members.map((m) => plan.approve(m, sponsor)), plan.execute()].map(id));
    expect(new Set(ids).size).toBe(7);
    expect(await id(plan.execute())).toBe(ids.at(-1));
  });
});
