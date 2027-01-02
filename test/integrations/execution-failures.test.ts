import { type Base64EncodedWireTransaction } from "@solana/kit";
import { describe, it, expect, vi } from "vitest";
import { createExecutionCoordinator, resumeProofExecution, type ProofReview } from "../../src/execution/coordinator.js";
import { decodeTransaction } from "../../src/transactions/decode.js";
import { proofExecutionHarness } from "../proof-execution.js";

describe("execution failure qualification in LiteSVM", () => {
  const { setup, deployment } = proofExecutionHarness();

  // Record actual delivery before calling the transport. An assertion thrown inside
  // a transport can be mistaken for an RPC failure, so compare outside the callback.
  async function observed(version: 0 | 1, route: Parameters<typeof setup>[1], sponsored: boolean, protectedDelivery = false) {
    const fixture = await setup(version, route, sponsored);
    const { config } = fixture,
      rpc = config.rpc;
    const local = rpc.sendTransaction!.bind(rpc);
    const reviews: ProofReview[] = [],
      publicWires: Base64EncodedWireTransaction[] = [],
      protectedWires: Base64EncodedWireTransaction[] = [];
    Reflect.set(rpc, "sendTransaction", (...args: Parameters<typeof local>) => {
      publicWires.push(args[0]);
      return local(...args);
    });
    const options = {
      ...config,
      submission: {
        ...config.submission,
        delivery: protectedDelivery
          ? {
              kind: "protected" as const,
              send: async (wire: Base64EncodedWireTransaction) => {
                protectedWires.push(wire);
                return local(wire, { encoding: "base64" }).send();
              },
            }
          : config.submission.delivery,
      },
    };
    async function approve(step: ProofReview) {
      const signers = await fixture.approve(step);
      reviews.push(step);
      return signers;
    }
    function verify(count: number) {
      const wires = protectedDelivery ? protectedWires : publicWires;
      expect(protectedDelivery ? publicWires : protectedWires).toHaveLength(0);
      expect(wires).toHaveLength(count);
      expect(reviews).toHaveLength(count);
      for (const [i, wire] of wires.entries()) {
        const decoded = decodeTransaction(wire);
        const { transaction } = reviews[i];
        expect(decoded.version).toBe(version);
        expect(decoded.signerAddresses).toEqual(transaction.signerAddresses);
        expect(Buffer.from(decoded.messageBytes)).toEqual(Buffer.from(transaction.messageBytes));
        expect(Buffer.from(wire, "base64")).toHaveLength(transaction.size.wireBytes);
      }
    }
    return { ...fixture, config: options, approve, verify };
  }

  for (const version of [0, 1] as const) {
    it.each(["standard", "protected", "sponsored"] as const)("v" + version + " %s sends exactly the reviewed direct packet", async (delivery) => {
      const { config, approve, verify, claimed, balance, fee } = await observed(version, "F2", delivery === "sponsored", delivery === "protected");
      const before = balance();
      const c = await createExecutionCoordinator(config);
      expect(c.transactionCount).toBe(1);
      await expect(
        c.execute(async () => {
          throw Error("declined");
        }),
      ).rejects.toThrow("declined");
      verify(0);
      expect(await c.execute(approve)).toBe("completed");
      const restored = await resumeProofExecution(config, c.executionId);
      expect(await restored.execute(approve)).toBe("completed");
      expect(claimed()).toBe(true);
      expect(before - balance()).toBe(fee);
      verify(1);
    });

    it("v" + version + " recovers all direct journal interruptions without replay", async () => {
      for (const boundary of ["planned", "prepared", "awaiting-signatures", "signed", "submitting", "submitted", "confirmed"]) {
        const { config, approve, claimed, crashAt, balance, fee } = await setup(version, "F2", false);
        const c = await createExecutionCoordinator(config);
        const before = balance();
        crashAt(boundary);
        await expect(c.execute(approve)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
        const accepted = boundary === "submitted" || boundary === "confirmed";
        expect(claimed()).toBe(accepted);
        const restored = await resumeProofExecution(config, c.executionId);
        const fresh = vi.fn(approve);
        expect(await restored.execute(fresh)).toBe("completed");
        expect(fresh).toHaveBeenCalledTimes(accepted ? 0 : 1);
        expect(before - balance()).toBe(fee);
        expect(claimed()).toBe(true);
      }
    });

    it("v" + version + " rejects expired wallet approval before any signer is called", async () => {
      const { config, verify, authority, claimed } = await observed(version, "F2", false);
      const c = await createExecutionCoordinator(config);
      const review = await c.prepareNextExecutionStep();
      const signTransactions = vi.fn(authority.signTransactions.bind(authority));
      const old = deployment().svm.getClock().slot;
      try {
        deployment().svm.warpToSlot(210n);
        await expect(c.submitExecutionStep(review, [{ address: authority.address, signTransactions }])).rejects.toThrow();
        expect(signTransactions).not.toHaveBeenCalled();
        expect(claimed()).toBe(false);
        verify(0);
      } finally {
        deployment().svm.warpToSlot(old);
      }
    });

    it("v" + version + " races different formats on one entitlement, then two independent records", async () => {
      // svmConnection normally advances the blockhash after every send. Hold a single
      // bank for this race so both signed transactions share a valid lifetime.
      const svm = deployment().svm;
      const advance = vi.spyOn(svm, "expireBlockhash").mockImplementation(() => {});
      try {
        const { config, claimed, approve } = await setup(version, "F2", false);
        const [a, b] = await Promise.all([
          createExecutionCoordinator(config),
          createExecutionCoordinator({ ...config, operationId: "other-" + config.operationId, request: { ...config.request, format: "F1" } }),
        ]);
        const [x, y] = await Promise.all([a.prepareNextExecutionStep(), b.prepareNextExecutionStep()]);
        const [xs, ys] = await Promise.all([approve(x), approve(y)]);
        const outcomes = await Promise.allSettled([a.submitExecutionStep(x, xs), b.submitExecutionStep(y, ys)]);
        expect(outcomes.filter((r) => r.status === "fulfilled" && r.value === "completed")).toHaveLength(1);
        expect(claimed()).toBe(true);
        const independent = await Promise.all([setup(version, "F2", false), setup(version, "F2", false)]);
        const results = await Promise.all(independent.map(async (f) => (await createExecutionCoordinator(f.config)).execute(f.approve)));
        expect(results).toEqual(["completed", "completed"]);
        expect(independent.every((f) => f.claimed())).toBe(true);
      } finally {
        advance.mockRestore();
        svm.expireBlockhash();
      }
    });
  }

  it.each([
    [0, "temporary"],
    [1, "incremental"],
  ] as const)("v%i %s recovers a lost confirmation on every step and refunds once", async (version, route) => {
    const { config, approve, verify, balance, fee, claimed, crashAt } = await observed(version, route, true);
    let c = await createExecutionCoordinator(config);
    const before = balance(),
      rent = config.sponsorship![route]!.rentLamports;
    const steps: string[] = [];
    for (let i = 0; i < c.transactionCount; i++) {
      const step = await c.prepareNextExecutionStep();
      expect(step.index).toBe(i);
      steps.push(step.step);
      crashAt("confirmed");
      await expect(c.submitExecutionStep(step, await approve(step))).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
      c = await resumeProofExecution(config, c.executionId);
      expect(c.budget.networkFeeLamports).toBe(fee * BigInt(i + 1));
    }
    expect(steps[0]).toBe("open");
    expect(steps.at(-1)).toBe("finish");
    expect(steps).toContain("write");
    if (route === "incremental") expect(steps).toContain("advance");
    expect(c.status).toBe("completed");
    expect(claimed()).toBe(true);
    expect(c.budget).toMatchObject({ rentLamports: rent, refundLamports: rent, outstandingRentLamports: 0n });
    expect(before - balance()).toBe(fee * BigInt(steps.length));
    verify(steps.length);
  });

  it("reconciles a cancellation that landed before its receipt was saved", async () => {
    const { config, approve, verify, crashAt, fee, balance, claimed } = await observed(0, "temporary", true);
    const c = await createExecutionCoordinator(config);
    const before = balance();
    const open = await c.prepareNextExecutionStep();
    await c.submitExecutionStep(open, await approve(open));
    crashAt("submitted");
    await expect(c.cancelProofExecution(approve)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    const recovered = await resumeProofExecution(config, c.executionId);
    expect(await recovered.cancelProofExecution(approve)).toBe("cancelled");
    expect(claimed()).toBe(false);
    expect(before - balance()).toBe(2n * fee);
    expect(recovered.budget.outstandingRentLamports).toBe(0n);
    verify(2);
  });

  it("holds a conflicting history slot for review and recovers from the original evidence", async () => {
    const { config, approve, verify, claimed, crashAt } = await observed(1, "F2", true);
    const c = await createExecutionCoordinator(config);
    crashAt("submitted");
    await expect(c.execute(approve)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    const rpc = config.rpc;
    const get = rpc.getTransaction.bind(rpc);
    Reflect.set(rpc, "getTransaction", (...args: Parameters<typeof get>) => ({
      send: async () => {
        const tx = await get(...args).send();
        return tx && { ...tx, slot: tx.slot + 1n };
      },
    }));
    const restored = await resumeProofExecution(config, c.executionId);
    expect(restored.status).toBe("disputed");
    expect(await restored.execute(approve)).toBe("disputed");
    Reflect.set(rpc, "getTransaction", get);
    expect(await restored.reconcileExecution()).toBe("completed");
    expect(claimed()).toBe(true);
    verify(1);
  });
});
