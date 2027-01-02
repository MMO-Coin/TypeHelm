import { blockhash } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { append } from "../execution-journal.js";
import { submitExecutionWithRetry } from "../../src/execution/retry.js";
import { submitAndConfirmTransaction, prepareTransaction, signPreparedTransaction } from "../../src/transactions.js";
import { hang, lost, reply, setup, status } from "../execution-retry.js";
import { key } from "../proof-f2.js";

describe("same-packet execution retries", () => {
  it("observes a processed packet through a missing status to finality without resending", async () => {
    const { handle, plan, signed, options, methods, record, signature } = await setup(1, 3, "finalized");
    methods.sendTransaction.mockImplementationOnce(() => {
      methods.getSignatureStatuses
        .mockReturnValueOnce(status("processed"))
        .mockReturnValueOnce(status())
        .mockReturnValueOnce(status("confirmed"))
        .mockReturnValue(status("finalized"));
      methods.getTransaction.mockReturnValueOnce(reply(null)).mockReturnValue(reply(record()));
      return reply(signature);
    });
    expect(await submitExecutionWithRetry(handle, plan, signed, options)).toMatchObject({ status: "finalized", attempts: 1 });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });
  it("rejects a concurrent writer before the second delivery", async () => {
    const { handle, journal, executionId, plan, signed, options, methods } = await setup();
    const checkClaim = vi.fn(async () => "unclaimed" as const);
    checkClaim.mockResolvedValueOnce("unclaimed").mockImplementationOnce(async () => {
      const observer = (await journal.recover(executionId))!;
      await append(observer, { status: "disputed" });
      return "unclaimed";
    });
    await expect(submitExecutionWithRetry(handle, plan, signed, { ...options, checkClaim })).rejects.toMatchObject({ code: "EXECUTION_ALREADY_ACTIVE" });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
    expect((await journal.recover(executionId))?.entry.state.status).toBe("disputed");
  });
  it("never sends if the history endpoint is on a different cluster", async () => {
    const { handle, plan, signed, options, methods } = await setup();
    methods.getGenesisHash.mockReturnValue(reply(key(98)));
    expect(await submitExecutionWithRetry(handle, plan, signed, options)).toMatchObject({ status: "disputed", attempts: 0 });
    expect(methods.getSignatureStatuses).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it("rechecks the original receipt when a claim lands between history and the account read", async () => {
    const { handle, plan, signed, options, methods, land } = await setup();
    const checkClaim = async () => {
      land();
      return "claimed" as const;
    };
    expect(await submitExecutionWithRetry(handle, plan, signed, { ...options, checkClaim })).toMatchObject({ status: "confirmed", attempts: 0 });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it.each([0, 1] as const)("recovers a lost v%i acceptance reply without sending twice", async (version) => {
    const { handle, plan, signed, options, signature, methods, land } = await setup(version);
    methods.sendTransaction.mockImplementationOnce(() => {
      land();
      return lost();
    });
    const result = await submitExecutionWithRetry(handle, plan, signed, options);
    expect(result).toMatchObject({ signature, status: "confirmed", attempts: 1 });
    expect(handle.entry.state.receipt?.signature).toBe(signature);
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
    await expect(submitAndConfirmTransaction(plan, signed, options)).rejects.toMatchObject({ code: "ALREADY_SUBMITTED" });
  });
  it.each([0, 1] as const)("limits v%i rebroadcasts to the original immutable bytes even when the caller mutates buffers", async (version) => {
    const { methods, wire, handle, plan, signed, options } = await setup(version);
    methods.sendTransaction.mockReturnValueOnce(lost());
    const pending = submitExecutionWithRetry(handle, plan, signed, options);
    signed.signatures[plan.feePayer]!.fill(0);
    Reflect.set(signed.messageBytes, 0, 0);
    expect(await pending).toMatchObject({ status: "unknown", attempts: 2 });
    expect(methods.sendTransaction.mock.calls.map(([b]) => b)).toEqual([wire, wire]);
    for (const [, config] of methods.sendTransaction.mock.calls)
      expect(config).toMatchObject({ maxRetries: 0n, skipPreflight: false, minContextSlot: plan.verificationSlot });
    expect(methods.getLatestBlockhash).toHaveBeenCalledTimes(1);
    expect(handle.entry.state.status).toBe("unknown");
    await expect(submitExecutionWithRetry(handle, plan, signed, options)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  });
  it.each([1, 3])("enforces the approved ceiling of %i sends including the original", async (cap) => {
    const { methods, handle, plan, signed, options } = await setup(0, cap);
    await expect(submitExecutionWithRetry(handle, plan, signed, { ...options, maxAttempts: 4 })).rejects.toThrow(RangeError);
    expect((await submitExecutionWithRetry(handle, plan, signed, { ...options, maxAttempts: 3 })).attempts).toBe(cap);
    expect(methods.sendTransaction).toHaveBeenCalledTimes(cap);
  });
  it("rechecks history after expiry and accepts a late confirmation", async () => {
    const { methods, handle, plan, signed, options, land } = await setup();
    methods.getBlockHeight
      .mockImplementationOnce(() => reply(700n))
      .mockImplementationOnce(() => {
        land("finalized");
        return reply(701n);
      });
    expect(await submitExecutionWithRetry(handle, plan, signed, options)).toMatchObject({ status: "finalized", attempts: 1 });
    expect(methods.getSignatureStatuses).toHaveBeenCalledTimes(3);
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });
  it("keeps a missing expired signature unresolved without rebuilding", async () => {
    const { methods, handle, plan, signed, options } = await setup();
    methods.getBlockHeight.mockReturnValueOnce(reply(700n)).mockReturnValue(reply(701n));
    expect(await submitExecutionWithRetry(handle, plan, signed, options)).toMatchObject({ status: "unknown", reason: "expired", attempts: 1 });
    expect(handle.entry.state.status).toBe("unknown");
    expect(methods.getLatestBlockhash).toHaveBeenCalledTimes(1);
  });
  it.each(["pending", "unavailable", "stale", "aborted", "mismatch", "rejected"])("does not rebroadcast after %s evidence", async (kind) => {
    const { methods, handle, plan, signed, options, signature } = await setup();
    const controller = new AbortController();
    methods.sendTransaction.mockImplementationOnce(() => {
      if (kind === "pending") methods.getSignatureStatuses.mockReturnValue(status("processed"));
      if (kind === "unavailable") methods.getTransaction.mockReturnValue(hang());
      if (kind === "stale") methods.getSignatureStatuses.mockReturnValue(status(null, null, 101n, 102n));
      if (kind === "aborted") controller.abort();
      if (kind === "mismatch") return reply("1".repeat(64));
      if (kind === "rejected")
        return {
          send: async () => {
            throw new Error("preflight rejected");
          },
        };
      return reply(signature);
    });
    const result = await submitExecutionWithRetry(handle, plan, signed, { ...options, abortSignal: controller.signal, timeoutMs: 100 });
    expect(result).toMatchObject({ status: "unknown", attempts: 1 });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });
  it("stops at a prior receipt or already consumed claim without authorizing a new payout", async () => {
    const prior = await setup();
    prior.land();
    expect(await submitExecutionWithRetry(prior.handle, prior.plan, prior.signed, prior.options)).toMatchObject({ status: "confirmed", attempts: 0 });
    const { methods, handle, plan, signed, options } = await setup();
    const checkClaim = vi.fn(async () => "claimed" as const);
    expect(await submitExecutionWithRetry(handle, plan, signed, { ...options, checkClaim })).toMatchObject({
      status: "unknown",
      reason: "claimed",
      attempts: 0,
    });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
  it("prevents a replacement signed with a different blockhash from using the original handle", async () => {
    const { methods, handle, plan, signed, options, request, payer, rpc } = await setup();
    const replacement = await prepareTransaction(rpc, request, {
      expectedGenesisHash: plan.genesisHash,
      lifetime: { blockhash: blockhash(key(18)), lastValidBlockHeight: 800n },
    });
    const changed = await signPreparedTransaction(replacement, [payer]);
    await expect(submitExecutionWithRetry(handle, replacement, changed, options)).rejects.toMatchObject({ code: "EXECUTION_ATTEMPT_MISMATCH" });
    await expect(submitExecutionWithRetry(handle, plan, changed, options)).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(handle.entry.state.signature).toBeDefined();
  });
  it("only sends protected packets to the original service, even after timeout or channel mutation", async () => {
    const { handle, plan, methods, signed, options, signature, wire, land } = await setup();
    const send = vi.fn(async (_wire: string) => signature);
    const delivery = { kind: "protected" as const, send };
    send
      .mockImplementationOnce(async () => {
        delivery.send = vi.fn(async () => signature);
        return new Promise<never>(() => {});
      })
      .mockImplementationOnce(async () => {
        land();
        return signature;
      });
    expect(await submitExecutionWithRetry(handle, plan, signed, { ...options, delivery, timeoutMs: 100 })).toMatchObject({ attempts: 2, status: "confirmed" });
    expect(send.mock.calls.map(([bytes]) => bytes)).toEqual([wire, wire]);
    expect(delivery.send).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
});
