import { describe, expect, it } from "vitest";
import {
  bindHistoryProvider,
  createLandingCoordinator,
  createTransactionCoordinator,
  resumeLandingExecution,
  resumeTransactionExecution,
  type HistoryRpc,
} from "../../src/execution.js";
import { transactionExample } from "../transaction-execution.js";
import { reply, status } from "../execution-retry.js";

describe.each([0, 1] as const)("v%i history policy", (version) => {
  it.each(["generic", "landing"])("keeps a required witness across %s restarts", async (kind) => {
    const { methods, options, approve, verifyEffects } = await transactionExample(version);
    const offline = {
      ...methods,
      getSignatureStatuses() {
        if (methods.sendTransaction.mock.calls.length) throw Error("offline");
        return status();
      },
    } as unknown as HistoryRpc;
    const config = (witness: HistoryRpc) => ({ ...options, submission: { ...options.submission, witnesses: [witness] } });
    const input = config(bindHistoryProvider(offline, "independent"));
    const policy = { observationRetries: 0 };
    const run = kind === "generic" ? await createTransactionCoordinator(input) : await createLandingCoordinator(input, policy);
    expect(await run.execute(approve)).toBe("pending");
    const resume = (opts: typeof options) =>
      kind === "generic" ? resumeTransactionExecution(opts, run.executionId) : resumeLandingExecution(opts, run.executionId, policy);
    const reconnect = (id: string) => config(bindHistoryProvider({ ...methods } as unknown as HistoryRpc, id));
    await expect(resume(options)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    await expect(resume(reconnect("different"))).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    expect(verifyEffects).not.toHaveBeenCalled();
    expect((await resume(reconnect("independent"))).status).toBe("completed");
    expect(approve).toHaveBeenCalledOnce();
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });

  it("rejects anonymous substitutions, duplicate providers and ambiguous names", async () => {
    const { options, methods } = await transactionExample(version);
    const anonymous = () => ({ ...methods }) as unknown as HistoryRpc;
    const config = (...witnesses: HistoryRpc[]) => ({ ...options, submission: { ...options.submission, witnesses } });
    const first = anonymous();
    const run = await createTransactionCoordinator(config(first));
    await expect(resumeTransactionExecution(config(anonymous()), run.executionId)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    await expect(createTransactionCoordinator(config(options.rpc))).rejects.toThrow();
    await expect(createTransactionCoordinator(config(bindHistoryProvider(anonymous(), "one"), bindHistoryProvider(anonymous(), "one")))).rejects.toThrow();
    expect(() => bindHistoryProvider(first, "renamed")).toThrow();
    expect(() => bindHistoryProvider(anonymous(), "https://rpc.example")).toThrow();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });

  it.each(["conflicting", "missing", "invalid"])("does not settle a %s witness fee", async (test) => {
    const { methods, options, approve, verifyEffects } = await transactionExample(version);
    const fee = test === "missing" ? undefined : test === "conflicting" ? 6000n : -1n;
    const witness = {
      ...methods,
      getTransaction: () => ({
        send: async () => {
          const tx = (await methods.getTransaction().send()) as { meta: Record<string, unknown> } | null;
          return tx && { ...tx, meta: { ...tx.meta, fee } };
        },
      }),
    } as unknown as HistoryRpc;
    const input = { ...options, submission: { ...options.submission, witnesses: [witness] } };
    const run = await createTransactionCoordinator(input);
    const expected = test === "missing" ? "pending" : "disputed";
    expect(await run.execute(approve)).toBe(expected);
    expect((await resumeTransactionExecution(input, run.executionId)).status).toBe(expected);
    expect(verifyEffects).not.toHaveBeenCalled();
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });

  it("reads finalized history when the status row disappears", async () => {
    const { options, methods, approve, control } = await transactionExample(version);
    control.level = "finalized";
    const input = { ...options, request: { ...options.request, commitment: "finalized" as const } };
    const run = await createTransactionCoordinator(input);
    expect(await run.execute(approve)).toBe("completed");
    methods.getSignatureStatuses.mockImplementation(() => status());
    methods.getTransaction.mockClear();
    const resume = () => resumeTransactionExecution(input, run.executionId);
    expect((await resume()).status).toBe("completed");
    expect(methods.getTransaction).toHaveBeenNthCalledWith(1, run.entry.state.signature, expect.objectContaining({ commitment: "finalized" }));
    methods.getTransaction.mockReturnValueOnce(reply(null));
    expect((await resume()).status).toBe("pending");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  });
});
