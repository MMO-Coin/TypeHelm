import { AccountRole, blockhash, compileTransaction, signTransaction, type Address, type Instruction, type KeyPairSigner } from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { createApprovalPlan } from "../../src/authorization/approvals.js";
import { profiles } from "../../src/authorization/policy.js";
import type { ApprovalProfile, ApprovalOperation } from "../../src/authorization/types.js";
import { buildTransactionMessage } from "../../src/transactions/message.js";
import { acct, customError, decodeAccount, deployFile, expectOk, fundedSigner, type BN, type Deployed } from "../harness.js";
import { key } from "../proof-f2.js";

describe("separately recorded approvals in LiteSVM", () => {
  let d: Deployed;
  beforeAll(async () => {
    d = await deployFile(fileURLToPath(new URL("../fixtures/authorization-approvals.ts", import.meta.url)), { svm: new LiteSVM().withSigverify(true) });
  });

  async function setup(profile: ApprovalProfile = "development", version: 0 | 1 = 0, delaySlots = 3n) {
    const { svm, programId } = d;
    const [sponsor, admin, recipient, rival, ...members] = await Promise.all(Array.from({ length: 4 + profiles[profile].members }, () => fundedSigner(svm)));
    const policy = {
      programAddress: programId,
      admin: admin.address,
      genesisHash: key(65),
      members: members.map((m) => m.address),
      profile,
      version: 4n,
      authorityGeneration: 8n,
      delaySlots,
    };
    const common = { nonce: 42n, expiresAtSlot: 200n, beneficiary: recipient.address };
    const operation: ApprovalOperation = profile === "council" ? { ...common, action: "pause", amount: 0n } : { ...common, action: "credit", amount: 700n };
    const plan = await createApprovalPlan(policy, operation);
    const warp = (slot: bigint) => svm.warpToSlot(slot);
    warp(100n);
    async function sign(ix: Instruction, signer?: KeyPairSigner, payer = sponsor) {
      const message = buildTransactionMessage(
        { version, feePayer: payer.address, computeUnitLimit: 500000, loadedAccountsDataSizeLimit: 8000000, instructions: [ix] },
        { blockhash: blockhash(svm.latestBlockhash()), lastValidBlockHeight: 500n },
      );
      return signTransaction(signer && signer.address !== payer.address ? [payer.keyPair, signer.keyPair] : [payer.keyPair], compileTransaction(message));
    }
    async function send(ix: Instruction, signer?: KeyPairSigner) {
      const result = svm.sendTransaction(await sign(ix, signer));
      svm.expireBlockhash();
      return result;
    }
    const account = (address: Address) => ({ address, ...acct(svm, address) });
    const snapshot = () => ({
      genesisHash: policy.genesisHash,
      slot: svm.getClock().slot,
      policy: account(plan.policyAddress),
      proposal: account(plan.proposalAddress),
      approvals: members
        .map((m) => plan.receiptAddress(m.address))
        .filter((a) => svm.getAccount(a).exists)
        .map(account),
    });
    const inspect = () => plan.inspect(snapshot());
    const effect = () => decodeAccount<{ credited: BN; paused: boolean }>(d, svm, "Policy", plan.policyAddress);
    const vote = (i: number) => send(plan.approve(members[i].address, sponsor.address), members[i]);
    const threshold = async () => {
      for (let i = 0; i < plan.threshold; i++) expectOk(await vote(i));
    };
    expectOk(await send(plan.createPolicy(), admin));
    const propose = () => send(plan.propose(members[0].address, sponsor.address), members[0]);
    expectOk(await propose());
    return { plan, operation, policy, sponsor, rival, admin, members, sign, send, propose, vote, threshold, snapshot, inspect, effect, warp };
  }

  function rejected(result: Parameters<typeof customError>[0], message: string) {
    expect(customError(result)).toBe(d.idl.errors!.find((e) => e.msg === message)!.code);
  }

  it.each([
    ["development", 0, 3],
    ["governance", 1, 5],
    ["council", 0, 2],
  ] as const)("requires the exact %s threshold on v%i", async (profile, version, count) => {
    const { inspect, plan, vote, warp, effect, send } = await setup(profile, version);
    expect(inspect()).toMatchObject({ approved: [], threshold: count, status: "pending" });
    for (let i = 0; i < count - 1; i++) expectOk(await vote(i));
    rejected(await send(plan.execute()), "approval threshold not met");
    warp(112n);
    expectOk(await vote(count - 1));
    expect(inspect()).toMatchObject({ readyAtSlot: 115n, status: "timelocked" });
    warp(114n);
    rejected(await send(plan.execute()), "timelock active");
    expectOk(await vote(count));
    warp(115n);
    expect(inspect().status).toBe("ready");
    expectOk(await send(plan.execute()));
    expect(effect().credited.toString()).toBe(profile === "council" ? "0" : "700");
    expect(effect().paused).toBe(profile === "council");
    expect(inspect().status).toBe("consumed");
    rejected(await send(plan.execute()), "already executed");
  });

  it("counts no implicit proposer or payer vote and rejects duplicate records", async () => {
    const { plan, sponsor, members, vote, inspect, send } = await setup();
    expectOk(await vote(0));
    expect(await vote(0)).toBeInstanceOf(FailedTransactionMetadata);
    const ix = plan.approve(members[1].address, sponsor.address);
    const changed = { ...ix, accounts: ix.accounts!.map((m, i) => (i === 0 ? { ...m, address: sponsor.address } : m)) };
    rejected(await send(changed), "not a member");
    expect(inspect().approved).toEqual([members[0].address]);
  });

  it("rejects an invented receipt address and a sponsor acting as a proposer", async () => {
    const { plan, members, policy, operation, sponsor, send, inspect } = await setup();
    const other = await createApprovalPlan(policy, { ...operation, nonce: 71n });
    const open = other.propose(members[0].address, sponsor.address);
    rejected(await send({ ...open, accounts: open.accounts!.map((m, i) => (i === 0 ? { ...m, address: sponsor.address } : m)) }), "not a member");
    const vote = plan.approve(members[0].address, sponsor.address);
    const forged = vote.accounts!.map((m, i) => (i === 3 ? { ...m, address: plan.receiptAddress(members[1].address) } : m));
    expect(await send({ ...vote, accounts: forged }, members[0])).toBeInstanceOf(FailedTransactionMetadata);
    expect(inspect().approved).toEqual([]);
  });

  it("never counts a receipt from another proposal and blocks cross-policy substitution", async () => {
    const { plan, policy, operation, members, admin, sponsor, send, vote, snapshot } = await setup();
    expectOk(await vote(0));
    const other = await createApprovalPlan({ ...policy, authorityGeneration: 9n }, operation);
    expectOk(await send(other.createPolicy(), admin));
    expectOk(await send(other.propose(members[0].address, sponsor.address), members[0]));
    expectOk(await send(other.approve(members[0].address, sponsor.address), members[0]));
    const address = other.receiptAddress(members[0].address);
    expect(() => plan.inspect({ ...snapshot(), approvals: [{ address, ...acct(d.svm, address) }] })).toThrow();
    const ix = plan.approve(members[1].address, sponsor.address);
    const accounts = ix.accounts!.map((m, i) => (i === 1 ? { ...m, address: other.policyAddress } : m));
    expect(await send({ ...ix, accounts }, members[1])).toBeInstanceOf(FailedTransactionMetadata);
    expect(plan.inspect(snapshot()).approved).toHaveLength(1);
  });

  it("rejects changed operations, payloads and account privileges", async () => {
    const { plan, operation, policy, admin, members, sponsor, send, threshold, warp, inspect } = await setup();
    const changed = await createApprovalPlan(policy, { ...operation, beneficiary: admin.address });
    rejected(await send(changed.approve(members[0].address, sponsor.address), members[0]), "wrong digest");
    await threshold();
    warp(110n);
    rejected(await send(changed.execute()), "changed operation");
    const ix = plan.execute();
    const data = Uint8Array.from(ix.data!);
    data[64] ^= 1;
    rejected(await send({ ...ix, data }), "changed operation");
    rejected(await send({ ...ix, accounts: ix.accounts!.map((m, i) => (i === 2 ? { ...m, role: AccountRole.WRITABLE } : m)) }), "changed privileges");
    rejected(await send({ ...ix, accounts: ix.accounts!.map((m, i) => (i === 2 ? { ...m, address: admin.address } : m)) }), "changed operation");
    expect(inspect().status).toBe("ready");
  });

  it("rejects revoked policies at approval and execution, including already quorate proposals", async () => {
    const { plan, admin, vote, threshold, warp, inspect, send } = await setup();
    await threshold();
    warp(110n);
    expectOk(await send(plan.revokePolicy(), admin));
    expect(inspect().status).toBe("revoked");
    rejected(await vote(4), "revoked policy");
    rejected(await send(plan.execute()), "revoked policy");
  });

  it("treats expiry as exclusive for both votes and execution", async () => {
    const { plan, threshold, warp, inspect, vote, send } = await setup();
    await threshold();
    warp(200n);
    expect(inspect().status).toBe("expired");
    rejected(await vote(3), "expired proposal");
    rejected(await send(plan.execute()), "expired proposal");
  });

  it("cannot reach threshold when the delay would end at expiry", async () => {
    const { warp, vote, inspect } = await setup();
    expectOk(await vote(0));
    expectOk(await vote(1));
    warp(197n);
    rejected(await vote(2), "delay exceeds lifetime");
    expect(inspect()).toMatchObject({ status: "pending", readyAtSlot: null });
  });

  it("allows an immediate pause only after two explicit votes at zero delay", async () => {
    const { vote, send, plan, effect } = await setup("council", 1, 0n);
    expectOk(await vote(1));
    rejected(await send(plan.execute()), "approval threshold not met");
    expectOk(await vote(2));
    expectOk(await send(plan.execute()));
    expect(effect().paused).toBe(true);
    expect(effect().credited.toString()).toBe("0");
  });

  it("serializes competing packets signed before either executor lands and burns the nonce", async () => {
    const { plan, threshold, warp, sign, rival, propose, effect, inspect } = await setup("development", 1);
    await threshold();
    warp(103n);
    const txs = await Promise.all([sign(plan.execute()), sign(plan.execute(), undefined, rival)]);
    const results = txs.map((tx) => d.svm.sendTransaction(tx));
    expectOk(results[0]);
    rejected(results[1], "already executed");
    expect(await propose()).toBeInstanceOf(FailedTransactionMetadata);
    expect(inspect().status).toBe("consumed");
    expect(effect().credited.toString()).toBe("700");
  });

  it("checks the council action on chain even for a hand-built proposal", async () => {
    const { plan, members, sponsor, send } = await setup("council", 1);
    const ix = plan.propose(members[1].address, sponsor.address);
    const data = Uint8Array.from(ix.data!);
    data[24] = 0;
    data[57] = 1;
    rejected(await send({ ...ix, data }, members[1]), "action forbidden");
  });

  it("validates ownership, complete distinct receipts and matching account bytes on readback", async () => {
    const { plan, snapshot, vote } = await setup();
    expectOk(await vote(0));
    expectOk(await vote(1));
    const s = snapshot(),
      [a, b] = s.approvals;
    expect(plan.inspect({ ...s, approvals: [b, a] }).approved).toHaveLength(2);
    for (const approvals of [[a], [a, a], [a, { ...b, programAddress: key(23) }], [a, { ...b, data: b.data.slice(1) }], [a, { ...b, address: a.address }]])
      expect(() => plan.inspect({ ...s, approvals })).toThrow();
    expect(() => plan.inspect({ ...s, genesisHash: key(33) })).toThrow();
    s.proposal.data[40] ^= 1;
    expect(() => plan.inspect(s)).toThrow();
  });
});
