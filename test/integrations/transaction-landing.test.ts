import { blockhash, type Base64EncodedWireTransaction } from "@solana/kit";
import { it, expect, vi } from "vitest";
import {
  createLandingCoordinator as create,
  resumeLandingExecution as resume,
  resumeTransactionExecution,
  createTransactionCoordinator,
  type TransactionReview,
} from "../../src/execution.js";
import { reply, status } from "../execution-retry.js";
import { transactionExample } from "../transaction-execution.js";
import { key } from "../proof-f2.js";

const policy = { pollIntervalMs: 1 };
function fresh(n = 16, height = 950n) {
  return reply({ context: { slot: 101n }, value: { blockhash: blockhash(key(n)), lastValidBlockHeight: height } });
}

it.each([0, 1] as const)("refreshes a near-expiry v%i packet before its first review", async (version) => {
  const f = await transactionExample(version);
  f.control.height = 693n;
  f.methods.getLatestBlockhash.mockImplementationOnce(() => fresh(15, 700n)).mockImplementation(() => fresh());
  const run = await create(f.options, policy);
  const reviews: TransactionReview[] = [];
  expect(
    await run.execute(async (item) => {
      reviews.push(item);
      return [f.payer];
    }),
  ).toBe("completed");
  expect(reviews.map((r) => r.transaction.blockhash)).toEqual([key(16)]);
  expect(reviews[0].transaction.resources.computeUnitLimit).toBe(55000);
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
  expect(run.budget).toMatchObject({ networkFeeLamports: 5000n, tipLamports: 0n });
});

it("reproduces the interrupted validator run with a stale simulation then a delayed signing wallet", async () => {
  const f = await transactionExample();
  f.methods.simulateTransaction.mockImplementationOnce(() => reply({ context: { slot: 101n }, value: { err: "BlockhashNotFound" } }));
  f.methods.getLatestBlockhash
    .mockImplementationOnce(() => fresh(14, 680n))
    .mockImplementationOnce(() => fresh(15, 700n))
    .mockImplementation(() => fresh());
  const run = await create(f.options, policy);
  const seen: TransactionReview[] = [];
  const slow = {
    ...f.payer,
    signTransactions: vi.fn(async (...args: Parameters<typeof f.payer.signTransactions>) => {
      const signatures = await f.payer.signTransactions(...args);
      f.control.height = 701n;
      return signatures;
    }),
  };
  expect(
    await run.execute(async (item) => {
      seen.push(item);
      return [seen.length === 1 ? slow : f.payer];
    }),
  ).toBe("completed");
  expect(slow.signTransactions).toHaveBeenCalledOnce();
  expect(seen.map((r) => r.transaction.blockhash)).toEqual([key(15), key(16)]);
  expect(run.entry.state.attempt).toBe(1);
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
});
it("requires another explicit approval after expiry and rejects a superseded review", async () => {
  const f = await transactionExample();
  const run = await create(f.options, policy);
  const stale = await run.prepareExecution();
  f.control.height = 701n;
  f.methods.getLatestBlockhash.mockImplementation(() => fresh());
  await expect(run.submitExecution(stale, [f.payer])).rejects.toMatchObject({ code: "BLOCKHASH_EXPIRED" });
  const next = await run.prepareExecution();
  await expect(run.submitExecution(stale, [f.payer])).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  expect(await run.submitExecution(next, [f.payer])).toBe("completed");
});
it("stops a stale RPC after one refresh and respects pinned lifetimes", async () => {
  for (const pinned of [false, true]) {
    const f = await transactionExample();
    f.control.height = 699n;
    f.methods.getLatestBlockhash.mockImplementation(() => fresh(15, 700n));
    const preparation = pinned ? { lifetime: { blockhash: blockhash(key(15)), lastValidBlockHeight: 700n } } : undefined;
    const run = await create({ ...f.options, preparation }, policy);
    await expect(run.execute(f.approve)).rejects.toMatchObject({ code: "BLOCKHASH_EXPIRED" });
    expect(f.methods.getLatestBlockhash).toHaveBeenCalledTimes(pinned ? 0 : 2);
    expect(f.approve).not.toHaveBeenCalled();
  }
});
it("refuses a higher quote on automatic refresh even below the original total limit", async () => {
  const f = await transactionExample();
  const run = await create(f.options, policy);
  const approve = vi.fn(async () => {
    f.control.height = 701n;
    f.methods.getLatestBlockhash.mockImplementation(() => fresh());
    f.methods.simulateTransaction.mockImplementation(() =>
      reply({ context: { slot: 101n }, value: { err: null, fee: 5001n, unitsConsumed: 50000n, loadedAccountsDataSize: 64000 } }),
    );
    return [f.payer];
  });
  await expect(run.execute(approve)).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
  expect(approve).toHaveBeenCalledOnce();
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
});
it("does not replace missing history after expiry or restart, then confirms the original packet", async () => {
  const f = await transactionExample();
  const send = f.methods.sendTransaction.getMockImplementation()!;
  f.methods.sendTransaction.mockImplementation((wire: string) => ({
    send: async () => {
      await send(wire).send();
      f.control.hide = true;
      f.control.height = 701n;
      throw new TypeError("interrupted validator");
    },
  }));
  const run = await create(f.options, policy);
  expect(await run.execute(f.approve)).toBe("pending");
  expect(run.entry.state.signature).toBeTruthy();
  const next = await resume(f.options, run.executionId, policy);
  expect(await next.execute(f.approve)).toBe("pending");
  f.control.hide = false;
  expect(await next.reconcileExecution()).toBe("completed");
  expect(next.entry.state.signature).toBe(run.entry.state.signature);
  expect(f.approve).toHaveBeenCalledOnce();
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
});
it("observes slow confirmation without resending a processed signature", async () => {
  const f = await transactionExample(1);
  const read = f.methods.getSignatureStatuses.getMockImplementation()!;
  let calls = 0;
  f.methods.getSignatureStatuses.mockImplementation(() => (++calls > 1 && calls < 7 ? status("processed") : read()));
  const run = await create(f.options, { ...policy, observationRetries: 6 });
  expect(await run.execute(f.approve)).toBe("completed");
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
});
it.each([undefined, 1, 3])("limits same-byte rebroadcast for %s sends and never adds fees", async (maxAttempts) => {
  const f = await transactionExample();
  f.control.hide = true;
  const run = await create({ ...f.options, policy: { ...f.options.policy, maxAttempts: 3 }, submission: { ...f.options.submission, maxAttempts } }, policy);
  expect(await run.execute(f.approve)).toBe("pending");
  expect(f.methods.sendTransaction).toHaveBeenCalledTimes(maxAttempts ?? 2);
  expect(new Set(f.methods.sendTransaction.mock.calls.map(([wire]) => wire)).size).toBe(1);
  expect(f.approve).toHaveBeenCalledOnce();
});
it("pins landing settings without changing default coordinator approvals", async () => {
  const f = await transactionExample();
  f.control.height = 699n;
  const normal = await createTransactionCoordinator(f.options);
  await normal.prepareExecution();
  await expect(resume(f.options, normal.executionId, policy)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
  const g = await transactionExample();
  const run = await create(g.options, policy);
  await run.prepareExecution();
  await expect(resumeTransactionExecution(g.options, run.executionId)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
  await expect(resume(g.options, run.executionId, { minRemainingBlocks: 1n })).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
});
it("keeps a protected retry on its original channel", async () => {
  const f = await transactionExample();
  const send = vi.fn(f.methods.sendTransaction.getMockImplementation()!);
  const delivery = { kind: "protected" as const, send: (wire: Base64EncodedWireTransaction) => send(wire).send() };
  f.control.hide = true;
  const run = await create({ ...f.options, protectedChannel: "relay", submission: { ...f.options.submission, delivery } }, policy);
  expect(await run.execute(f.approve)).toBe("pending");
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
});
it("requires new approval if preflight first detects expiry before handoff", async () => {
  const f = await transactionExample();
  const run = await create(f.options, policy);
  const initial = await run.prepareExecution();
  f.methods.getSignatureStatuses.mockImplementationOnce(() => {
    f.control.height = 701n;
    return status();
  });
  f.methods.getLatestBlockhash.mockImplementation(() => fresh());
  await expect(run.submitExecution(initial, [f.payer])).rejects.toMatchObject({ code: "BLOCKHASH_EXPIRED" });
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  expect(run.status).toBe("ready");
  expect(await run.execute(f.approve)).toBe("completed");
  expect(f.approve).toHaveBeenCalledOnce();
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
});
it("does not sign or deliver when the wallet declines a refreshed request", async () => {
  const f = await transactionExample();
  const run = await create(f.options, policy);
  let prompts = 0;
  await expect(
    run.execute(async () => {
      if (++prompts === 2) throw Error("declined");
      f.control.height = 701n;
      f.methods.getLatestBlockhash.mockImplementation(() => fresh());
      return [f.payer];
    }),
  ).rejects.toThrow("declined");
  expect(prompts).toBe(2);
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
});
it("ignores a repeated blockhash context older than the reviewed slot", async () => {
  const f = await transactionExample();
  f.control.height = 695n;
  const run = await create(f.options, policy);
  await expect(run.execute(f.approve)).rejects.toMatchObject({ code: "INVALID_TRANSACTION_LIFETIME" });
  expect(f.approve).not.toHaveBeenCalled();
});
it("reconciles a late v1 inclusion after an expired rebroadcast check", async () => {
  const f = await transactionExample(1);
  const send = f.methods.sendTransaction.getMockImplementation()!;
  let polls = 0;
  f.methods.sendTransaction.mockImplementation((wire) => ({
    send: async () => {
      const sig = await send(wire).send();
      f.control.height = 701n;
      f.control.hide = true;
      return sig;
    },
  }));
  const history = f.methods.getSignatureStatuses.getMockImplementation()!;
  f.methods.getSignatureStatuses.mockImplementation(() => {
    if (++polls === 4) f.control.hide = false;
    return history();
  });
  const run = await create(f.options, policy);
  expect(await run.execute(f.approve)).toBe("completed");
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
  expect(f.approve).toHaveBeenCalledOnce();
});
