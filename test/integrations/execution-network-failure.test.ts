import { it, expect, vi } from "vitest";
import { createTransactionCoordinator as create, resumeTransactionExecution as resume } from "../../src/execution/transaction-coordinator.js";
import { transactionExample } from "../transaction-execution.js";
import { reply } from "../execution-retry.js";
import { key } from "../proof-f2.js";
import { versions, label } from "../fixtures/production/failure-matrix.js";

for (const version of versions) {
  it(label(version, "lost-response"), async () => {
    const { options, methods, approve } = await transactionExample(version);
    const land = methods.sendTransaction.getMockImplementation()!;
    let accepted = "";
    methods.sendTransaction.mockImplementation((wire) => ({
      send: async () => {
        accepted = await land(wire).send();
        throw Error("dropped acknowledgement");
      },
    }));
    const c = await create(options);
    expect(await c.execute(approve)).toBe("completed");
    expect(c.entry.state.receipt?.signature).toBe(accepted);
    expect(accepted).not.toBe("");
    expect(methods.getTransaction).toHaveBeenCalledWith(accepted, expect.objectContaining({ maxSupportedTransactionVersion: version }));
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
  });
  it(label(version, "rpc-unavailable"), async () => {
    const { options, methods, approve } = await transactionExample(version);
    const land = methods.sendTransaction.getMockImplementation()!;
    const history = methods.getSignatureStatuses.getMockImplementation()!;
    methods.sendTransaction.mockImplementation((wire) => ({
      send: async () => {
        const id = await land(wire).send();
        methods.getSignatureStatuses.mockImplementation(() => {
          throw Error("unavailable");
        });
        return id;
      },
    }));
    const c = await create(options);
    expect(await c.execute(approve)).toBe("pending");
    expect(c.entry.state.status).toBe("unknown");
    const restored = await resume(options, c.executionId);
    expect(restored.entry.state.signature).toBe(c.entry.state.signature);
    expect(await restored.execute(approve)).toBe("pending");
    methods.getSignatureStatuses.mockImplementation(history);
    expect(await restored.reconcileExecution()).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
  });
  it(label(version, "blockhash-expiry"), async () => {
    const { options, methods, approve, control } = await transactionExample(version);
    control.hide = true;
    const input = { ...options, submission: { ...options.submission, maxAttempts: 1 } };
    const c = await create(input);
    expect(await c.execute(approve)).toBe("pending");
    control.height = c.entry.state.preparation!.lastValidBlockHeight + 1n;
    const next = await resume(input, c.executionId);
    expect(await next.execute(approve)).toBe("pending");
    await expect(next.prepareExecution()).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    control.hide = false;
    expect(await next.reconcileExecution()).toBe("completed");
    expect(next.entry.state.receipt?.signature).toBe(c.entry.state.signature);
    expect(methods.getLatestBlockhash).toHaveBeenCalledOnce();
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
  });
  it(label(version, "wrong-cluster"), async () => {
    const { options, methods, approve } = await transactionExample(version);
    vi.spyOn(methods, "getGenesisHash").mockReturnValue(reply(key(22)));
    const c = await create(options);
    await expect(c.execute(approve)).rejects.toMatchObject({ code: "CLUSTER_MISMATCH" });
    expect(approve).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
}
