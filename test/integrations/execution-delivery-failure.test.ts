import { describe, it, expect, vi } from "vitest";
import { createExecutionCoordinator, resumeProofExecution } from "../../src/execution/coordinator.js";
import { createTransactionCoordinator } from "../../src/execution/transaction-coordinator.js";
import { executeAuthorizedTransaction, reconcileProtectedTransaction } from "../../src/execution/delivery/protected.js";
import { proofExecutionHarness } from "../proof-execution.js";
import { protectedExample } from "../protected-execution.js";
import { transactionExample } from "../transaction-execution.js";
import { versions, label } from "../fixtures/production/failure-matrix.js";

describe("delivery and proof recovery", () => {
  const { setup, deployment } = proofExecutionHarness();
  for (const version of versions) {
    it(label(version, "partial-upload"), async () => {
      const { config, approve, claimed, fee, balance, crashAt } = await setup(version, "incremental", true);
      const start = balance();
      const c = await createExecutionCoordinator(config);
      const open = await c.prepareNextExecutionStep();
      await c.submitExecutionStep(open, await approve(open));
      const write = await c.prepareNextExecutionStep();
      expect(write.step).toBe("write");
      crashAt("created");
      await expect(c.submitExecutionStep(write, await approve(write))).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
      expect(c.entry.state.status).toBe("confirmed");
      const restored = await resumeProofExecution(config, c.executionId);
      expect(restored.entry.proof?.completed).toHaveLength(2);
      const remaining: number[] = [];
      expect(
        await restored.execute(async (review) => {
          remaining.push(review.index);
          return approve(review);
        }),
      ).toBe("completed");
      expect(remaining).toEqual(Array.from({ length: c.transactionCount - 2 }, (_, i) => i + 2));
      expect(claimed()).toBe(true);
      expect(start - balance()).toBe(fee * BigInt(c.transactionCount));
    });
    it(label(version, "missing-account"), async () => {
      const { config, approve, claimed, balance } = await setup(version, "temporary", true);
      const c = await createExecutionCoordinator(config);
      const open = await c.prepareNextExecutionStep();
      await c.submitExecutionStep(open, await approve(open));
      const saved = await config.journal.list();
      const afterOpen = balance();
      const rpc = config.rpc;
      const accounts = rpc.getMultipleAccounts.bind(rpc);
      const reads = vi.spyOn(rpc, "getTransaction");
      const hidden = vi.fn((ids: Parameters<typeof accounts>[0]) => ({
        send: async () => {
          const response = await accounts(ids, { encoding: "base64" }).send();
          return { ...response, value: response.value.map((value, i) => (ids[i] === c.sessionAddress ? null : value)) };
        },
      }));
      Reflect.set(rpc, "getMultipleAccounts", hidden);
      try {
        await expect(resumeProofExecution(config, c.executionId)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
        expect(reads).toHaveBeenCalledWith(c.entry.proof!.completed[0].signature, expect.anything());
        expect(hidden).toHaveBeenCalled();
        expect(await config.journal.list()).toEqual(saved);
        expect(balance()).toBe(afterOpen);
        expect(claimed()).toBe(false);
      } finally {
        Reflect.set(rpc, "getMultipleAccounts", accounts);
        reads.mockRestore();
      }
      const restored = await resumeProofExecution(config, c.executionId);
      expect(restored.entry.state.stepIndex).toBe(1);
      expect(await restored.cancelProofExecution(approve)).toBe("cancelled");
    });
    it(label(version, "closed-account"), async () => {
      for (const cancel of [false, true]) {
        const { config, approve, claimed, balance, fee } = await setup(version, "temporary", true);
        const start = balance();
        const c = await createExecutionCoordinator(config);
        if (cancel) {
          const open = await c.prepareNextExecutionStep();
          await c.submitExecutionStep(open, await approve(open));
          await c.cancelProofExecution(approve);
        } else await c.execute(approve);
        expect(deployment().svm.getAccount(c.sessionAddress!).exists).toBe(false);
        const restored = await resumeProofExecution(config, c.executionId);
        const unexpected = vi.fn(() => {
          throw Error("duplicate delivery");
        });
        expect(await restored.execute(unexpected)).toBe(cancel ? "cancelled" : "completed");
        expect(unexpected).not.toHaveBeenCalled();
        expect(claimed()).toBe(!cancel);
        expect(start - balance()).toBe(fee * BigInt(cancel ? 2 : c.transactionCount));
      }
    });
    it(label(version, "sponsor-unavailable"), async () => {
      const { config, approve, authority, claimed, balance, fee } = await setup(version, "F2", true);
      const start = balance();
      const c = await createExecutionCoordinator(config);
      const first = await c.prepareNextExecutionStep();
      await expect(c.submitExecutionStep(first, [authority])).rejects.toMatchObject({ code: "MISSING_REQUIRED_SIGNER" });
      expect(claimed()).toBe(false);
      expect(balance()).toBe(start);
      const restored = await resumeProofExecution(config, c.executionId);
      await expect(restored.submitExecutionStep(first, await approve(first))).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
      expect(await restored.execute(approve)).toBe("completed");
      expect(claimed()).toBe(true);
      expect(start - balance()).toBe(fee);
    });
    it(label(version, "fee-cap"), async () => {
      const { options, methods, approve } = await transactionExample(version);
      const c = await createTransactionCoordinator({ ...options, request: { ...options.request, maxTransactionFeeLamports: 4999n } });
      await expect(c.execute(approve)).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
      expect(approve).not.toHaveBeenCalled();
      expect(methods.sendTransaction).not.toHaveBeenCalled();
    });
    it(label(version, "stale-authority"), async () => {
      const f = await protectedExample(version);
      const permit = await f.issue();
      await expect(executeAuthorizedTransaction({ ...f.options, authorityGeneration: 2n }, f.relay, permit, f.access)).rejects.toMatchObject({
        code: "EXECUTION_ID_MISMATCH",
      });
      expect(f.custody.take).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      expect(f.methods.sendTransaction).not.toHaveBeenCalled();
    });
    it("v" + version + " protected response loss during authorization expiry", async () => {
      const f = await protectedExample(version);
      const permit = await f.issue();
      f.control.hide = true;
      f.lookup.mockResolvedValue(null);
      f.send.mockImplementation(async (_, wire) => {
        await f.land(wire).send();
        throw Error("relay response lost");
      });
      expect((await executeAuthorizedTransaction(f.options, f.relay, permit, f.access)).status).toBe("pending");
      f.clock.now = permit.expiresAt;
      expect((await reconcileProtectedTransaction(f.options, f.relay, permit)).status).toBe("pending");
      f.control.hide = false;
      expect((await reconcileProtectedTransaction(f.options, f.relay, permit)).status).toBe("completed");
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.custody.take).toHaveBeenCalledOnce();
      expect(f.approve).toHaveBeenCalledOnce();
      expect(f.methods.sendTransaction).not.toHaveBeenCalled();
    });
  }
});
