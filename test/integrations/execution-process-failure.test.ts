import { it, expect, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { createTransactionCoordinator as create, resumeTransactionExecution as resume } from "../../src/execution/transaction-coordinator.js";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { openIndexedDbOperationStore, type OperationStore } from "../../src/execution/operation-store.js";
import { transactionExample } from "../transaction-execution.js";
import { label, versions } from "../fixtures/production/failure-matrix.js";

for (const version of versions) {
  for (const [fault, last] of [
    ["before-preparation", "created"],
    ["after-preparation", "prepared"],
    ["wallet-review", "awaiting-signatures"],
    ["signed-before-send", "signed"],
    ["before-rpc-response", "submitting"],
  ] as const) {
    it(label(version, fault), async () => {
      const { options, approve, methods, control } = await transactionExample(version);
      const factory = new IDBFactory();
      const open = () => openIndexedDbOperationStore("process", factory);
      const disk = await open();
      let interrupted = false;
      // Simulate termination after the durable write. When a packet has
      // left the process, lose the reply and prevent the next journal write.
      const sent = last === "submitting";
      if (sent) {
        const land = methods.sendTransaction.getMockImplementation()!;
        methods.sendTransaction.mockImplementation((wire) => ({
          send: async () => {
            await land(wire).send();
            control.hide = true;
            throw Error("response lost");
          },
        }));
      }
      const store: OperationStore = {
        ...disk,
        async compareAndSwap(id, old, next) {
          if (sent && methods.sendTransaction.mock.calls.length) {
            interrupted = true;
            throw Error("worker terminated");
          }
          const committed = await disk.compareAndSwap(id, old, next);
          if (
            committed &&
            !sent &&
            last !== "awaiting-signatures" &&
            (await (await createOperationJournal(disk, options.operation)).lookup())?.status === last
          ) {
            interrupted = true;
            throw Error("commit reply lost");
          }
          return committed;
        },
      };
      const input = { ...options, store, submission: { ...options.submission, maxAttempts: 1 } };
      const run = async () => {
        const c = await create(input);
        return c.execute(async () => {
          if (last === "awaiting-signatures") {
            interrupted = true;
            throw Error("wallet closed");
          }
          return approve();
        });
      };
      if (last === "awaiting-signatures") await expect(run()).rejects.toThrow("wallet closed");
      else await expect(run()).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
      expect(interrupted).toBe(true);
      expect(methods.sendTransaction).toHaveBeenCalledTimes(sent ? 1 : 0);
      expect(methods.getLatestBlockhash).toHaveBeenCalledTimes(last === "created" ? 0 : 1);
      disk.close();
      const reopened = await open();
      try {
        const previous = await (await createOperationJournal(reopened, options.operation)).lookup();
        expect(previous?.status).toBe(last);
        const fresh = vi.fn(() => approve());
        const restored = await resume({ ...input, store: reopened }, previous!.executionId);
        if (sent) {
          expect(await restored.execute(fresh)).toBe("pending");
          control.hide = false;
          expect(await restored.reconcileExecution()).toBe("completed");
        } else {
          expect(restored.entry.state.attempt).toBe(1);
          expect(restored.entry.state.signature).toBeUndefined();
          expect(await restored.execute(fresh)).toBe("completed");
        }
        expect(fresh).toHaveBeenCalledTimes(sent ? 0 : 1);
        expect(methods.getLatestBlockhash).toHaveBeenCalledTimes(sent || last === "created" ? 1 : 2);
        expect(approve).toHaveBeenCalledTimes(last === "signed" ? 2 : 1);
        expect(methods.sendTransaction).toHaveBeenCalledOnce();
        expect(await (await resume({ ...input, store: reopened }, previous!.executionId)).execute(fresh)).toBe("completed");
        expect(methods.sendTransaction).toHaveBeenCalledOnce();
        expect(fresh).toHaveBeenCalledTimes(sent ? 0 : 1);
      } finally {
        reopened.close();
      }
    });
  }
}
