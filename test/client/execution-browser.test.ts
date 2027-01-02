import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import { inspectBrowserExecution, openBrowserExecutionStore } from "../../src/execution/browser.js";
import { encodeBinding } from "../../src/execution/operation-store.js";
import { createTransactionCoordinator } from "../../src/execution/transaction-coordinator.js";
import type { ExecutionId } from "../../src/execution/types.js";
import { deriveBusinessOperationId } from "../../src/execution/operation.js";
import { refund } from "../fixtures/production/operations.js";
import { transactionExample } from "../transaction-execution.js";
import { key } from "../proof-f2.js";

const expected = ("exec:v1:" + "a".repeat(64)) as ExecutionId;
const refundId = await deriveBusinessOperationId(refund);

it("reports missing and pruned history without granting a fresh start", async () => {
  const store = await openBrowserExecutionStore("history", { factory: new IDBFactory() });
  try {
    expect(await inspectBrowserExecution(store, refund)).toEqual({ action: "recovery-required", reason: "missing" });
    const row = await encodeBinding({ operationId: refundId, beneficiary: refund.beneficiary, executionId: expected, row: null });
    expect(await store.compareAndSwap(refundId, null, row)).toBe(true);
    expect(await inspectBrowserExecution(store, refund, expected)).toEqual({ action: "recovery-required", reason: "pruned" });
    expect(await store.read(refundId)).toBe(row);
  } finally {
    store.close();
  }
});

it("pins the expected execution and beneficiary on rediscovery without altering the original approval", async () => {
  const factory = new IDBFactory();
  const store = await openBrowserExecutionStore("known", { factory });
  const { options, methods } = await transactionExample();
  const coordinator = await createTransactionCoordinator({ ...options, store });
  await coordinator.prepareExecution();
  const before = await store.read(refundId);
  store.close();
  const reopened = await openBrowserExecutionStore("known", { factory });
  try {
    await expect(inspectBrowserExecution(reopened, refund, expected)).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
    await expect(inspectBrowserExecution(reopened, { ...refund, beneficiary: key(86) })).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    expect(await inspectBrowserExecution(reopened, refund, coordinator.executionId)).toMatchObject({
      action: "fresh-approval",
      state: { status: "awaiting-signatures" },
    });
    expect(await reopened.read(refundId)).toBe(before);
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  } finally {
    reopened.close();
  }
});

it("keeps corrupt data for investigation and rejects an unavailable store", async () => {
  const store = await openBrowserExecutionStore("damaged", { factory: new IDBFactory() });
  await store.compareAndSwap(refundId, null, "broken");
  await expect(inspectBrowserExecution(store, refund)).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
  expect(await store.read(refundId)).toBe("broken");
  store.close();
  await expect(inspectBrowserExecution(store, refund)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
});

it("rejects invalid open deadlines", () => {
  for (const timeoutMs of [0, -1, NaN, 2 ** 31]) expect(() => openBrowserExecutionStore("known", { timeoutMs })).toThrow(RangeError);
});
