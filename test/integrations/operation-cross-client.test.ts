import { it, expect } from "vitest";
import { bindBusinessOperation, createOperationJournal, resumeTransactionExecution } from "@typehelm/cli/execution";
import { openSqliteKeeperStore } from "@typehelm/cli/execution/node";
import { createMmoAdapter } from "../../scripts/mmo-adapter.ts";
import { refund, refundId } from "../fixtures/production/operations.js";
import { leaseFile } from "../execution-lease.js";
import { transactionExample } from "../mmo-sdk.js";
import { key } from "../proof-f2.js";

it.each([0, 1] as const)("keeps the v%i wallet's refund bound through keeper takeover and recovery", async (version) => {
  const { path, track } = leaseFile();
  const first = track(await openSqliteKeeperStore(path, { create: true }));
  const wallet = createMmoAdapter(first, "wallet");
  const a = await transactionExample(version);
  const b = await transactionExample(version === 0 ? 1 : 0);
  const binding = await bindBusinessOperation(a.options.operation);
  expect(binding.operationId).toBe(refundId);
  const job = { ...a.options, operation: binding, approve: a.approve, submission: { ...a.options.submission, maxAttempts: 1 } };
  a.control.hide = true;
  expect(await wallet.perform(job)).toBe("pending");
  first.close();

  const second = track(await openSqliteKeeperStore(path));
  const keeper = createMmoAdapter(second, "keeper");
  const retry = { ...b.options.operation, feePayer: b.payer.address, rpc: b.options.rpc, version: b.options.request.version, blockhash: key(37) };
  expect(await bindBusinessOperation(retry, binding)).toEqual(binding);
  await expect(keeper.perform({ ...b.options, operation: retry, approve: b.approve })).rejects.toMatchObject({ code: expect.stringMatching(/^OPERATION_/) });
  expect(b.approve).not.toHaveBeenCalled();
  expect(b.methods.sendTransaction).not.toHaveBeenCalled();
  await expect(keeper.reserve({ ...refund, beneficiary: key(57) }, binding)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
  await expect(keeper.reserve({ ...refund, beneficiary: key(57) })).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });

  const owner = await createMmoAdapter(second, "recovery").reserve(refund, binding);
  expect(owner?.existing).toBeTruthy();
  try {
    const journal = await createOperationJournal(owner!.store, refund);
    expect(journal.operationId).toBe(binding.operationId);
    expect(await journal.lookup()).toEqual(owner!.existing);
    journal.close();
    a.control.hide = false;
    const resumed = await resumeTransactionExecution({ ...job, store: owner!.store }, owner!.existing!.executionId);
    expect(await resumed.reconcileExecution()).toBe("completed");
    expect(a.methods.sendTransaction).toHaveBeenCalledOnce();
    expect(a.approve).toHaveBeenCalledOnce();
  } finally {
    owner!.release();
  }
});

it("binds one checkpoint claim across proof encodings and delivery versions", async () => {
  const claim = { ...refund, action: "proof-claim", nonce: 42n };
  const binding = await bindBusinessOperation(claim);
  for (const format of ["F1", "F2"])
    for (const version of [0, 1]) {
      const attempt = { ...claim, format, version, payer: key(version + 8) };
      expect(await bindBusinessOperation(attempt, binding)).toEqual(binding);
    }
  expect((await bindBusinessOperation({ ...claim, nonce: 43n })).operationId).not.toBe(binding.operationId);
});
