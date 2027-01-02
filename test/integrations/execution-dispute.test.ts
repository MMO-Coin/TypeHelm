import { it, expect } from "vitest";
import { createTransactionCoordinator as create, resumeTransactionExecution as resume } from "../../src/execution/transaction-coordinator.js";
import type { HistoryRpc } from "../../src/execution/reconciliation.js";
import { transactionExample } from "../transaction-execution.js";
import { status, reply } from "../execution-retry.js";
import { versions, label } from "../fixtures/production/failure-matrix.js";

for (const version of versions) {
  it(label(version, "conflicting-providers"), async () => {
    const { options, methods, approve, verifyEffects } = await transactionExample(version);
    let conflict = true;
    const witness = {
      ...methods,
      getSignatureStatuses: () => (conflict && methods.sendTransaction.mock.calls.length ? status("confirmed", null, 110n) : methods.getSignatureStatuses()),
      getTransaction: () => ({
        send: async () => {
          const tx = await methods.getTransaction().send();
          return tx && conflict ? { ...tx, slot: 110n } : tx;
        },
      }),
    } as unknown as HistoryRpc;
    const input = { ...options, submission: { ...options.submission, witnesses: [witness] } };
    const c = await create(input);
    expect(await c.execute(approve)).toBe("disputed");
    expect(c.entry.state.status).toBe("disputed");
    const restored = await resume(input, c.executionId);
    expect(await restored.execute(approve)).toBe("disputed");
    expect(verifyEffects).not.toHaveBeenCalled();
    conflict = false;
    expect(await restored.reconcileExecution()).toBe("completed");
    expect(verifyEffects).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });
  it(label(version, "unknown-history"), async () => {
    const { options, methods, approve, verifyEffects } = await transactionExample(version);
    const history = methods.getTransaction.getMockImplementation()!;
    methods.getTransaction.mockImplementation(() => reply(null));
    const c = await create(options);
    expect(await c.execute(approve)).toBe("pending");
    const next = await resume(options, c.executionId);
    expect(next.entry.state.status).toBe("unknown");
    expect(next.entry.state.signature).toBe(c.entry.state.signature);
    expect(verifyEffects).not.toHaveBeenCalled();
    methods.getTransaction.mockImplementation(history);
    verifyEffects.mockResolvedValueOnce("unknown");
    expect(await next.reconcileExecution()).toBe("pending");
    expect(next.entry.state.status).toBe("confirmed");
    expect(await (await resume(options, c.executionId)).execute(approve)).toBe("completed");
    expect(approve).toHaveBeenCalledOnce();
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });
}
