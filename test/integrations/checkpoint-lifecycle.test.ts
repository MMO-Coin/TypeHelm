import { AccountRole, getBase64EncodedWireTransaction, type KeyPairSigner } from "@solana/kit";
import { beforeEach, describe, expect, it } from "vitest";
import { createExecutionCoordinator, resumeProofExecution, type ProofCoordinatorOptions } from "../../src/execution/coordinator.js";
import { recoverProofSession } from "../../src/execution/recovery.js";
import { createMemoryJournal } from "../../src/execution/memory.js";
import { CHECKPOINT_SPACE } from "../../src/proofs/checkpoint.js";
import { createCheckpointLifecycle } from "../../src/proofs/checkpoint-lifecycle.js";
import type { TemporaryStep } from "../../src/proofs/temporary.js";
import { prepareTransaction, type PreparedTransaction } from "../../src/transactions/prepare.js";
import { signPreparedTransaction } from "../../src/transactions/sign.js";
import { acct, fundedSigner } from "../harness.js";
import { checkpointPair, observationOnly } from "../proof-checkpoint.js";
import { proofExecutionHarness } from "../proof-execution.js";

async function send(rpc: ProofCoordinatorOptions["rpc"], tx: PreparedTransaction, signer: KeyPairSigner) {
  const signed = await signPreparedTransaction(tx, [signer]);
  if (!rpc.sendTransaction) throw new Error("Missing LiteSVM send adapter");
  return rpc.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64" }).send();
}

describe("confirmed proof account lifecycle in LiteSVM", () => {
  const { deployment, setup, provider, seed } = proofExecutionHarness();
  beforeEach(() => {
    deployment().svm.warpToSlot(150n);
  });
  it.each([0, 1] as const)("resolves competing v%i publishers, shares a read-only cache and refunds only the winning funder", async (version) => {
    const { svm, programId } = deployment();
    const first = await fundedSigner(svm),
      second = await fundedSigner(svm),
      cleaner = await fundedSigner(svm);
    const [a, b] = await checkpointPair(version === 1 ? "binary-v1" : "utf8", first.address, second.address, programId);
    const claimedA = await seed(a),
      claimedB = await seed(b);
    const rentLamports = svm.minimumBalanceForRentExemption(BigInt(CHECKPOINT_SPACE));
    const approval = { programAddress: programId, rentLamports, maxRentLamports: rentLamports };
    const rpc = provider(5000n);
    const left = await createCheckpointLifecycle(rpc, { ...a, version });
    const right = await createCheckpointLifecycle(rpc, { ...b, version });
    expect(left.address).toBe(right.address);
    expect((await left.refresh()).status).toBe("miss");
    expect(svm.getAccount(left.address).exists).toBe(false);
    const [pub, race] = await Promise.all([left.planPublication(approval), right.planPublication(approval)]);
    if (pub.status !== "planned" || race.status !== "planned") throw new Error("Expected independent publication quotes");
    const prepare = async (p: TemporaryStep) => prepareTransaction(rpc, p.request, p.preparation!);
    const [one, two] = await Promise.all([prepare(pub.selected), prepare(race.selected)]);
    const before = acct(svm, first.address).lamports;
    const publication = await send(rpc, one, first);
    expect(before - acct(svm, first.address).lamports).toBe(rentLamports + 5000n);
    await expect(send(rpc, two, second)).rejects.toThrow();
    expect(await right.reconcilePublication(150n)).toMatchObject({ status: "hit", funder: first.address, lockedRentLamports: rentLamports });
    expect((await right.planPublication(approval)).status).toBe("hit");
    const short = await createCheckpointLifecycle(rpc, { ...observationOnly(b), version });
    const claims = await Promise.all([left.planClaim(), short.planClaim()]);
    const original = acct(svm, left.address);
    for (const [i, { selected }] of claims.entries()) {
      if (selected?.route !== "checkpoint") throw new Error("Expected shared checkpoint");
      expect(selected.plan.request.instructions[0].accounts![3]).toEqual({ address: left.address, role: AccountRole.READONLY });
      await send(rpc, await prepare(selected.plan), i === 0 ? first : second);
    }
    expect(claimedA() && claimedB()).toBe(true);
    expect(acct(svm, left.address)).toEqual(original);
    const cleanup = { version, caller: cleaner.address, maxTransactionFeeLamports: 5000n };
    await expect(right.planCleanup(cleanup)).rejects.toThrow("expired");
    svm.warpToSlot(200n);
    await expect(left.planClaim()).rejects.toThrow("Expired");
    await expect(right.planCleanup({ ...cleanup, maxTransactionFeeLamports: 4999n })).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
    const close = await right.planCleanup(cleanup);
    expect(close.funder).toBe(first.address);
    await expect(close.reconcile(publication)).rejects.toThrow("Unexpected cleanup");
    const funderBalance = acct(svm, first.address).lamports,
      cleanerBalance = acct(svm, cleaner.address).lamports;
    const signature = await send(rpc, close.transaction, cleaner);
    expect(await close.reconcile(signature)).toMatchObject({
      status: "refunded",
      funder: first.address,
      refundLamports: rentLamports,
      networkFeeLamports: 5000n,
    });
    expect(acct(svm, first.address).lamports - funderBalance).toBe(rentLamports);
    expect(cleanerBalance - acct(svm, cleaner.address).lamports).toBe(5000n);
    const history = rpc.getTransaction.bind(rpc);
    Reflect.set(rpc, "getTransaction", (...args: Parameters<typeof history>) => ({
      send: async () => {
        const tx = await history(...args).send();
        return tx && { ...tx, meta: { ...tx.meta, postBalances: tx.meta?.postBalances.map(() => 0n) } };
      },
    }));
    await expect(close.reconcile(signature)).rejects.toThrow("Unverified rent refund");
    expect((await left.refresh()).status).toBe("miss");
    await expect(right.planCleanup(cleanup)).rejects.toThrow();
  });
  it.each(["temporary", "incremental"] as const)("recovers an incomplete %s session without opening a second PDA", async (route) => {
    const { config, approve, balance, fee, claimed } = await setup(0, route, true);
    const initial = balance();
    const c = await createExecutionCoordinator(config);
    const session = await recoverProofSession(config.rpc, config, "rpc");
    expect((await session.refresh()).status).toBe("missing");
    for (let i = 0; i < 2; i++) {
      const item = await c.prepareNextExecutionStep();
      await c.submitExecutionStep(item, await approve(item));
    }
    const rent = config.sponsorship![route]!.rentLamports;
    expect(await session.refresh()).toMatchObject({ status: "active", index: 2, lockedRentLamports: rent, funder: config.request.feePayer });
    const openAccount = deployment().svm.getAccount(session.address);
    const duplicate = await createExecutionCoordinator({ ...config, journal: createMemoryJournal() });
    await expect(duplicate.prepareNextExecutionStep()).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    expect(initial - balance()).toBe(rent + 2n * fee);
    const resumed = await resumeProofExecution(config, session.executionId);
    expect((await resumed.prepareNextExecutionStep()).index).toBe(2);
    expect(await resumed.execute(approve)).toBe("completed");
    expect(claimed()).toBe(true);
    expect((await session.refresh()).status).toBe("missing");
    expect(initial - balance()).toBe(fee * BigInt(c.transactionCount));
    if (!openAccount.exists) throw new Error("Expected original PDA");
    deployment().svm.setAccount(openAccount);
    await expect(session.refresh()).rejects.toThrow("reappeared");
  });
  it.each(["temporary", "incremental"] as const)("allows independent cleanup of expired %s after evidence expiry", async (route) => {
    const { svm } = deployment();
    const cleaner = await fundedSigner(svm);
    const { config, approve, balance, fee, claimed } = await setup(0, route, true);
    const initial = balance();
    const c = await createExecutionCoordinator(config);
    const open = await c.prepareNextExecutionStep();
    await c.submitExecutionStep(open, await approve(open));
    const session = await recoverProofSession(config.rpc, config, "rpc");
    const cleanup = { caller: cleaner.address, version: 0 as const, maxTransactionFeeLamports: 5000n };
    await expect(session.planCleanup(cleanup)).rejects.toThrow("authority");
    svm.warpToSlot(205n);
    expect(await session.refresh()).toMatchObject({ status: "expired", slotsRemaining: 0n });
    const rpc = provider(5000n);
    const recovered = await recoverProofSession(rpc, config, "rpc");
    const close = await recovered.planCleanup(cleanup);
    const signature = await send(rpc, close.transaction, cleaner);
    expect(await close.reconcile(signature)).toMatchObject({
      status: "refunded",
      funder: config.request.feePayer,
      refundLamports: config.sponsorship![route]!.rentLamports,
    });
    expect(initial - balance()).toBe(fee);
    expect(claimed()).toBe(false);
    await expect(recovered.planCleanup(cleanup)).rejects.toThrow("missing");
  });
});
