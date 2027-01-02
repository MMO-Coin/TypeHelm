import { describe, it, expect, vi } from "vitest";
import { createTransactionCoordinator as create, resumeTransactionExecution as resume } from "../../src/execution/transaction-coordinator.js";
import { transactionExample } from "../transaction-execution.js";
import { key } from "../proof-f2.js";
import { JITO_TIP_ACCOUNTS } from "../../src/jito.js";
import { AccountRole, address } from "@solana/kit";

describe("generic transaction coordinator", () => {
  it.each([0, 1] as const)("keeps the reviewed v%i message and charges one confirmed fee", async (version) => {
    const { options, payer, methods, approve, verifyEffects, instructions } = await transactionExample(version);
    const original = structuredClone(options.request);
    const pending = create(options);
    instructions[0].data[0] = 0;
    const c = await pending;
    expect(c.status).toBe("ready");
    expect(() => c.reviewExecution()).toThrow();
    const review = await c.prepareExecution();
    expect(review.transaction.version).toBe(version);
    expect(review.authority).toBe(payer.address);
    expect(review.instructions[0].data?.[0]).toBe(55);
    expect(review.fees.baseLamports).toBe(5000n);
    expect(c.reviewExecution()).toBe(review);
    expect(await c.prepareExecution()).toBe(review);
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(2);
    expect(c.entry.state.status).toBe("awaiting-signatures");
    await expect(c.submitExecution({ ...review }, [payer])).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    await expect(c.submitExecution(review, [])).rejects.toMatchObject({ code: "MISSING_REQUIRED_SIGNER" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(await c.submitExecution(review, [payer])).toBe("completed");
    expect(c.getExecutionStatus()).toBe("completed");
    expect(c.budget.networkFeeLamports).toBe(5000n);
    expect(await c.execute(approve)).toBe("completed");
    expect(approve).not.toHaveBeenCalled();
    const recovered = await resume({ ...options, request: original }, c.executionId);
    expect(recovered.status).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
    expect(verifyEffects).toHaveBeenCalledTimes(2);
  });

  it("rejects post-review mutation and never invokes a signer on a changed message", async () => {
    const { options, payer, methods } = await transactionExample();
    const c = await create(options);
    const review = await c.prepareExecution();
    (review.transaction.messageBytes as unknown as Uint8Array)[1] ^= 1;
    await expect(c.submitExecution(review, [payer])).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("keeps the v0 default and resolves lookups against the approved accounts", async () => {
    const { options, control, approve } = await transactionExample();
    const table = key(7);
    control.loaded = { writable: [options.operation.beneficiary], readonly: [key(44)] };
    const ix = options.request.instructions[0];
    const instructions = [{ ...ix, accounts: [...ix.accounts!, { address: key(44), role: AccountRole.READONLY }] }];
    const c = await create({
      ...options,
      request: {
        feePayer: options.request.feePayer,
        instructions,
        lookupTables: [table],
        lookupSnapshot: { slot: 90n, tables: [{ address: table, keys: [options.operation.beneficiary, key(44)] }] },
      },
    });
    expect((await c.prepareExecution()).transaction.size.lookupBytes).toBeGreaterThan(0);
    expect(await c.execute(approve)).toBe("completed");
    control.loaded.writable = [key(55)];
    expect(await c.reconcileExecution()).toBe("disputed");
  });

  it("rejects v1 lookup tables before approval", async () => {
    const { options, approve } = await transactionExample(1);
    const request = { ...options.request, lookupTables: [key(9)] };
    const c = await create({ ...options, request: request as typeof options.request });
    await expect(c.execute(approve)).rejects.toMatchObject({ code: "INVALID_LOOKUP_TABLE" });
    expect(approve).not.toHaveBeenCalled();
  });

  it("requires the designated authority in the prepared signer set", async () => {
    const { options, approve, methods } = await transactionExample();
    const c = await create({ ...options, authority: key(6) });
    await expect(c.execute(approve)).rejects.toMatchObject({ code: "EXECUTION_ATTEMPT_MISMATCH" });
    expect(approve).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("pins the cluster, authority, delivery service and commitment", async () => {
    const { options, approve } = await transactionExample();
    const evidence = options.submission.rpcEvidence;
    await expect(create({ ...options, submission: { ...options.submission, rpcEvidence: { ...evidence, genesisHash: key(5) } } })).rejects.toMatchObject({
      code: "INVALID_EXECUTION_INTENT",
    });
    const c = await create(options);
    await expect(resume({ ...options, request: { ...options.request, commitment: "finalized" } }, c.executionId)).rejects.toMatchObject({
      code: "OPERATION_MISMATCH",
    });
    await expect(resume({ ...options, authority: key(6) }, c.executionId)).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
    await expect(
      resume({ ...options, protectedChannel: "relay", submission: { ...options.submission, delivery: { kind: "protected", send: vi.fn() } } }, c.executionId),
    ).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    expect(await c.cancelTransactionExecution()).toBe("cancelled");
    expect(await (await resume(options, c.executionId)).execute(approve)).toBe("cancelled");
    expect(approve).not.toHaveBeenCalled();
  });

  it("rejects rent, tip, total and priority excess before wallet approval", async () => {
    const { options, approve } = await transactionExample(1);
    const cap = { code: "FEE_CAP_EXCEEDED" };
    await expect(create({ ...options, rentLamports: 1n })).rejects.toMatchObject(cap);
    const tip = {
      programAddress: address("11111111111111111111111111111111"),
      accounts: [
        { address: options.authority, role: AccountRole.WRITABLE_SIGNER },
        { address: JITO_TIP_ACCOUNTS[0], role: AccountRole.WRITABLE },
      ],
      data: Uint8Array.of(2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0),
    };
    await expect(create({ ...options, request: { ...options.request, instructions: [...options.request.instructions, tip] } })).rejects.toMatchObject(cap);
    const total = await create({ ...options, request: { ...options.request, maxTransactionFeeLamports: 4999n } });
    await expect(total.execute(approve)).rejects.toMatchObject(cap);
    const { options: other } = await transactionExample(1);
    const bid = await create({
      ...other,
      request: { version: 1, feePayer: other.request.feePayer, instructions: other.request.instructions, priorityFeeLamports: 501n },
    });
    await expect(bid.execute(approve)).rejects.toMatchObject(cap);
    expect(approve).not.toHaveBeenCalled();
  });

  it("guards concurrent approvals and handles an expired review", async () => {
    const { options, methods, control, approve } = await transactionExample();
    const c = await create(options);
    await expect(
      c.execute(async () => {
        await expect(c.execute(approve)).rejects.toMatchObject({ code: "EXECUTION_ALREADY_ACTIVE" });
        control.height = 701n;
        return approve();
      }),
    ).rejects.toMatchObject({ code: "BLOCKHASH_EXPIRED" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(await c.cancelTransactionExecution()).toBe("cancelled");
  });

  it("uses the selected protected relay exclusively", async () => {
    const { options, approve, methods } = await transactionExample();
    const send = vi.fn(async (_wire: string) => {
      throw new TypeError("unavailable");
    });
    const c = await create({ ...options, protectedChannel: "relay", submission: { ...options.submission, delivery: { kind: "protected", send } } });
    expect(await c.execute(approve)).toBe("pending");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toBe(send.mock.calls[1][0]);
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    await expect(c.cancelTransactionExecution()).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  });

  it.each(["unknown", "mismatch"] as const)("keeps transport success separate from %s effects", async (effect) => {
    const { options, approve, verifyEffects, methods } = await transactionExample();
    verifyEffects.mockResolvedValue(effect);
    const c = await create(options);
    expect(await c.execute(approve)).toBe(effect === "unknown" ? "pending" : "disputed");
    expect(c.entry.state.status).toBe("confirmed");
    const recovered = await resume(options, c.executionId);
    expect(recovered.status).toBe(c.status);
    verifyEffects.mockResolvedValue("verified");
    expect(await recovered.reconcileExecution()).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("accounts for a failed landing and skips successful effect verification", async () => {
    const { options, control, approve, verifyEffects } = await transactionExample();
    control.err = { InstructionError: [0, "failure"] };
    const c = await create(options);
    expect(await c.execute(approve)).toBe("failed");
    expect(c.budget.networkFeeLamports).toBe(5000n);
    expect(verifyEffects).not.toHaveBeenCalled();
  });

  it("disputes a changed historical charge", async () => {
    const { options, control, approve } = await transactionExample();
    control.fee = 5001n;
    expect(await (await create(options)).execute(approve)).toBe("disputed");
  });
});
