import { IDBFactory } from "fake-indexeddb";
import { describe, it, expect, vi } from "vitest";
import { createTransactionCoordinator as create, resumeTransactionExecution as resume } from "../../src/execution/transaction-coordinator.js";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { openIndexedDbOperationStore } from "../../src/execution/operation-store.js";
import { transactionExample } from "../transaction-execution.js";

describe("generic transaction restart", () => {
  it.each([0, 1] as const)("requests fresh approval after signing v%i but losing the submitting write", async (version) => {
    const { options, approve, methods } = await transactionExample(version);
    const factory = new IDBFactory();
    const open = () => openIndexedDbOperationStore("transactions", factory);
    const store = await open();
    const c = await create({
      ...options,
      store: {
        ...store,
        async compareAndSwap(...args: Parameters<typeof store.compareAndSwap>) {
          const row = JSON.parse(args[2].slice(65))[4];
          if (row && JSON.parse(row.slice(65)).events.at(-1)?.status === "submitting") throw Error("write unavailable");
          return store.compareAndSwap(...args);
        },
      },
    });
    await expect(c.execute(approve)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    expect(c.entry.state.status).toBe("signed");
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    store.close();
    const reopened = await open();
    try {
      const discovery = await createOperationJournal(reopened, options.operation);
      expect(await discovery.lookup()).toEqual({ executionId: c.executionId, status: "signed" });
      const fresh = await resume({ ...options, store: reopened }, c.executionId);
      expect(fresh.status).toBe("ready");
      expect(fresh.entry.state.attempt).toBe(1);
      expect(fresh.entry.state.signature).toBeUndefined();
      expect(approve).toHaveBeenCalledOnce();
      expect(await fresh.execute(approve)).toBe("completed");
      expect(approve).toHaveBeenCalledTimes(2);
      expect(methods.sendTransaction).toHaveBeenCalledOnce();
    } finally {
      reopened.close();
    }
  });

  it("grants one reservation and rejects the superseded wallet review", async () => {
    const { options, payer, methods, approve } = await transactionExample();
    const race = await Promise.allSettled([create(options), create(options)]);
    expect(race.filter((x) => x.status === "rejected")).toMatchObject([{ reason: { code: "OPERATION_ALREADY_BOUND" } }]);
    const winner = race.find((x) => x.status === "fulfilled")!.value;
    const old = await winner.prepareExecution();
    const second = await resume(options, winner.executionId);
    await expect(winner.submitExecution(old, [payer])).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    await expect(second.submitExecution(old, [payer])).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(await second.execute(approve)).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });

  it("waits through missing history without another wallet request or delivery", async () => {
    const { options, methods, control, approve } = await transactionExample();
    const original = { ...options, submission: { ...options.submission, maxAttempts: 1 } };
    control.hide = true;
    const c = await create(original);
    expect(await c.execute(approve)).toBe("pending");
    const restored = await resume(original, c.executionId);
    expect(await restored.execute(approve)).toBe("pending");
    await expect(restored.prepareExecution()).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    control.hide = false;
    expect(await restored.reconcileExecution()).toBe("completed");
    expect(approve).toHaveBeenCalledOnce();
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });

  it("waits for finality and fresh effect evidence", async () => {
    const { options, methods, control, approve, verifyEffects } = await transactionExample(1);
    const original = { ...options, request: { ...options.request, commitment: "finalized" as const } };
    const c = await create(original);
    expect(await c.execute(approve)).toBe("pending");
    expect(verifyEffects).not.toHaveBeenCalled();
    control.level = "finalized";
    verifyEffects.mockRejectedValueOnce(Error("account unavailable"));
    const restored = await resume(original, c.executionId);
    expect(restored.status).toBe("pending");
    expect(restored.entry.state.status).toBe("finalized");
    expect(await restored.reconcileExecution()).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });

  it("keeps an explicit cancellation bound across restart", async () => {
    const { options, methods, store } = await transactionExample();
    const c = await create(options);
    await c.cancelTransactionExecution();
    await expect(createOperationJournal(store, options.operation, { replaceUnsent: c.executionId })).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    const approve = vi.fn();
    expect(await (await resume(options, c.executionId)).execute(approve)).toBe("cancelled");
    expect(approve).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
});
