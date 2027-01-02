import { describe, expect, it, vi } from "vitest";
import { AccountRole, address, getSignatureFromTransaction, lamports, type Base64EncodedWireTransaction } from "@solana/kit";
import { FailedTransactionMetadata } from "litesvm";
import { JITO_TIP_ACCOUNTS } from "../../src/jito.js";
import { rpcError } from "../../src/tools/svmrpc.js";
import { decodeTransaction } from "../../src/transactions/decode.js";
import { reply, status } from "../execution-retry.js";
import { createExecutionCoordinator, resumeProofExecution } from "../../src/execution/coordinator.js";
import { planProofOperation } from "../../src/proofs/execution.js";
import { proofExecutionHarness } from "../proof-execution.js";

describe("proof execution budgets in LiteSVM", () => {
  const { setup, deployment } = proofExecutionHarness();
  it.each([0, 1] as const)("v%i prices the final CU limit and enforces the sponsor's smaller cap", async (version) => {
    const { config, approve, balance, fee } = await setup(version, version === 0 ? "F2" : "F1", true);
    const initial = balance();
    const c = await createExecutionCoordinator({
      ...config,
      adaptiveFees: {},
      policy: { ...config.policy, maxPriorityFeeLamports: 100000n },
      sponsorship: { ...config.sponsorship!, maxPriorityFeeLamports: 73n },
    });
    const step = await c.prepareNextExecutionStep();
    expect(step.market).toMatchObject({ sampleCount: 5, microLamportsPerCU: 100000n });
    expect(step.fees.priorityLamports).toBe(73n);
    expect(step.transaction.transactionFeeLamports).toBe(fee + 73n);
    expect(c.entry.fees).toEqual(step.fees);
    expect(c.budget.reservedFeeLamports).toBe(fee + 73n);
    expect(await c.submitExecutionStep(step, await approve(step))).toBe("completed");
    expect(c.budget).toMatchObject({ baseLamports: fee, priorityLamports: 73n, networkFeeLamports: fee + 73n, reservedFeeLamports: 0n });
    expect(initial - balance()).toBe(c.budget.networkFeeLamports);
    expect(await c.reconcileExecution()).toBe("completed");
    expect(c.budget.networkFeeLamports).toBe(fee + 73n);
  });
  it.each([
    [0, "temporary"],
    [1, "incremental"],
  ] as const)("reserves later v%i %s fees and recovers the spent budget", async (version, route) => {
    const { config, approve, balance, fee, claimed } = await setup(version, route, true);
    const initial = balance();
    const settings = {
      ...config,
      adaptiveFees: {},
      policy: { ...config.policy, maxPriorityFeeLamports: 5000n },
      sponsorship: { ...config.sponsorship!, maxPriorityFeeLamports: 2000n },
    };
    const total = BigInt((await planProofOperation(settings, "rpc")).steps.length) * fee + 13n;
    settings.sponsorship.maxTotalFeeLamports = total;
    let c = await createExecutionCoordinator(settings);
    const relaxed = { ...settings, sponsorship: { ...settings.sponsorship, maxTotalFeeLamports: total + 1n } };
    await expect(resumeProofExecution(relaxed, c.executionId)).rejects.toMatchObject({ code: "EXECUTION_ATTEMPT_MISMATCH" });
    const open = await c.prepareNextExecutionStep();
    expect(open.fees.priorityLamports).toBe(13n);
    await c.submitExecutionStep(open, await approve(open));
    const rent = settings.sponsorship[route]!.rentLamports;
    expect(c.budget).toMatchObject({
      networkFeeLamports: fee + 13n,
      remainingFeeLamports: total - fee - 13n,
      rentLamports: rent,
      outstandingRentLamports: rent,
    });
    const restored = await resumeProofExecution(settings, c.executionId);
    expect(restored.budget).toEqual(c.budget);
    c = restored;
    expect(
      await c.execute(async (review) => {
        expect(review.fees.priorityLamports).toBe(0n);
        return approve(review);
      }),
    ).toBe("completed");
    expect(claimed()).toBe(true);
    expect(c.budget).toMatchObject({
      networkFeeLamports: total,
      remainingFeeLamports: 0n,
      rentLamports: rent,
      refundLamports: rent,
      outstandingRentLamports: 0n,
    });
    expect(initial - balance()).toBe(total);
    expect((await resumeProofExecution(settings, c.executionId)).budget).toEqual(c.budget);
  });
  it("blocks an absent sponsor cap and a session with insufficient base fees before opening", async () => {
    const { config, balance, fee } = await setup(0, "temporary", true);
    const before = balance();
    for (const maxTotalFeeLamports of [undefined!, fee]) {
      const settings = { ...config, adaptiveFees: {}, sponsorship: { ...config.sponsorship!, maxTotalFeeLamports } };
      await expect(createExecutionCoordinator(settings)).rejects.toMatchObject({ code: "INVALID_EXECUTION_INTENT" });
    }
    expect(await config.journal.list()).toHaveLength(0);
    expect(balance()).toBe(before);
  });
  it("does not reopen the fee budget on cancellation", async () => {
    const { config, approve, fee, balance } = await setup(0, "temporary", true);
    const before = balance();
    const c = await createExecutionCoordinator(config);
    const open = await c.prepareNextExecutionStep();
    await c.submitExecutionStep(open, await approve(open));
    expect(await c.cancelProofExecution(approve)).toBe("cancelled");
    expect(c.budget).toMatchObject({
      networkFeeLamports: 2n * fee,
      remainingFeeLamports: config.policy.maxTotalFeeLamports - 2n * fee,
      outstandingRentLamports: 0n,
    });
    expect(c.budget.refundLamports).toBeGreaterThan(0n);
    expect(before - balance()).toBe(2n * fee);
  });
  it("stops before wallet approval when a quote is unavailable", async () => {
    const { config, approve } = await setup(0, "F2", false);
    const rpc = config.rpc;
    const simulate = rpc.simulateTransaction.bind(rpc);
    Reflect.set(rpc, "simulateTransaction", (...args: Parameters<typeof simulate>) => ({
      send: async () => {
        const result = await simulate(...args).send();
        return { ...result, value: { ...result.value, fee: null } };
      },
    }));
    const c = await createExecutionCoordinator({ ...config, adaptiveFees: {} });
    const wallet = vi.fn(approve);
    await expect(c.execute(wallet)).rejects.toMatchObject({ code: "FEE_UNAVAILABLE" });
    expect(wallet).not.toHaveBeenCalled();
  });
  it("stops on missing historical fees before the next session step", async () => {
    const { config, approve } = await setup(0, "temporary", true);
    const history = config.rpc.getTransaction.bind(config.rpc);
    Reflect.set(config.rpc, "getTransaction", (...args: Parameters<typeof history>) => ({
      send: async () => {
        const result = await history(...args).send();
        return result && { ...result, meta: { ...result.meta, fee: undefined } };
      },
    }));
    const c = await createExecutionCoordinator(config);
    const wallet = vi.fn(approve);
    await expect(c.execute(wallet)).rejects.toMatchObject({ code: "FEE_UNAVAILABLE" });
    expect(wallet).toHaveBeenCalledTimes(1);
    expect(c.status).toBe("pending");
    expect(c.budget.reservedFeeLamports).toBeGreaterThan(0n);
    await expect(resumeProofExecution(config, c.executionId)).rejects.toMatchObject({ code: "FEE_UNAVAILABLE" });
  });
  it.each([false, true])("charges a network fee once and rolls back tips on failure (%s)", async (fail) => {
    const { config, approve, balance, fee, claimed } = await setup(1, "F2", false);
    const { svm } = deployment();
    const recipient = JITO_TIP_ACCOUNTS[0];
    const system = address("11111111111111111111111111111111");
    svm.setAccount({ address: recipient, programAddress: system, lamports: lamports(2000000n), space: 0n, executable: false, data: new Uint8Array() });
    const data = Buffer.alloc(12);
    data.writeUInt32LE(2);
    data.writeBigUInt64LE(1000n, 4);
    const tip = {
      programAddress: system,
      data,
      accounts: [
        { address: config.request.feePayer, role: AccountRole.WRITABLE_SIGNER },
        { address: recipient, role: AccountRole.WRITABLE },
      ],
    };
    const settings = {
      ...config,
      adaptiveFees: {},
      policy: { ...config.policy, maxPriorityFeeLamports: 30n, maxTipLamports: 1000n },
      request: { ...config.request, after: [tip] },
    };
    const before = balance();
    if (fail) {
      // Make the evidence inactive after simulation. Execute the actual signed
      // packet and expose its failed receipt through the test history RPC.
      const claim = config.request.claim;
      if (claim.verifier !== "evidence") throw new Error("Expected evidence");
      const evidence = claim.context.records[0].address;
      Reflect.set(config.rpc, "sendTransaction", (wire: Base64EncodedWireTransaction) => ({
        send: async () => {
          const account = svm.getAccount(evidence);
          if (!account.exists) throw new Error("Missing evidence");
          const bytes = Uint8Array.from(account.data);
          bytes[93] = 0;
          svm.setAccount({ ...account, data: bytes });
          const tx = decodeTransaction(wire);
          const result = svm.sendTransaction(tx as never);
          if (!(result instanceof FailedTransactionMetadata)) throw new Error("Expected a failed claim");
          const err = rpcError(result.err());
          const slot = svm.getClock().slot;
          Reflect.set(config.rpc, "getSignatureStatuses", () => status("confirmed", err, slot, slot));
          Reflect.set(config.rpc, "getTransaction", () => reply({ version: 1, slot, transaction: [wire, "base64"], meta: { err, fee: before - balance() } }));
          return getSignatureFromTransaction(tx);
        },
      }));
    }
    const c = await createExecutionCoordinator(settings);
    expect(await c.execute(approve)).toBe(fail ? "failed" : "completed");
    expect(claimed()).toBe(!fail);
    expect(c.budget).toMatchObject({
      networkFeeLamports: fee + 30n,
      tipLamports: fail ? 0n : 1000n,
      failedAttempts: fail ? 1 : 0,
      failedFeeLamports: fail ? fee + 30n : 0n,
      remainingFeeLamports: settings.policy.maxTotalFeeLamports - fee - 30n,
    });
    expect(before - balance()).toBe(c.budget.networkFeeLamports + c.budget.tipLamports);
    expect((await resumeProofExecution(settings, c.executionId)).budget).toEqual(c.budget);
  });
  it("rejects stale market evidence before signing and requires a fresh review", async () => {
    const { config, approve, balance } = await setup(0, "F2", false);
    const initial = balance();
    const settings = { ...config, adaptiveFees: {} };
    const c = await createExecutionCoordinator(settings);
    const reviewed = await c.prepareNextExecutionStep();
    deployment().svm.warpToSlot(161n);
    await expect(c.prepareNextExecutionStep()).rejects.toMatchObject({ code: "INVALID_FEE_QUOTE" });
    await expect(c.submitExecutionStep(reviewed, await approve(reviewed))).rejects.toMatchObject({ code: "INVALID_FEE_QUOTE" });
    expect(balance()).toBe(initial);
    const resumed = await resumeProofExecution(settings, c.executionId);
    expect((await resumed.prepareNextExecutionStep()).market?.contextSlot).toBe(161n);
  });
});
