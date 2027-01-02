import { lamports } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { createExecutionCoordinator, resumeProofExecution } from "../../src/execution/coordinator.js";
import { bindHistoryProvider } from "../../src/execution/history-policy.js";
import { acct } from "../harness.js";
import { proofExecutionHarness } from "../proof-execution.js";

describe("proof execution coordinator in LiteSVM", () => {
  const { setup, deployment } = proofExecutionHarness();
  it("pins the proof witness through restart before the next approval", async () => {
    const { config, approve } = await setup(0, "temporary", true);
    const input = (id: string) => ({
      ...config,
      submission: { ...config.submission, witnesses: [bindHistoryProvider({ ...config.rpc }, id)] },
    });
    const run = await createExecutionCoordinator(input("archive"));
    const open = await run.prepareNextExecutionStep();
    await run.submitExecutionStep(open, await approve(open));
    await expect(resumeProofExecution(config, run.executionId)).rejects.toMatchObject({ code: "EXECUTION_ATTEMPT_MISMATCH" });
    await expect(resumeProofExecution(input("other"), run.executionId)).rejects.toMatchObject({ code: "EXECUTION_ATTEMPT_MISMATCH" });
    const next = await resumeProofExecution(input("archive"), run.executionId);
    expect(await next.cancelProofExecution(approve)).toBe("cancelled");
  });
  it.each([
    [0, "F1", false],
    [1, "F2", true],
    [0, "checkpoint", true],
    [0, "temporary", true],
    [1, "incremental", true],
  ] as const)("recovers v%i %s across approval, submission and closure", async (version, route, sponsored) => {
    const { config, claimed, approve, fee, balance, authority, crashAt } = await setup(version, route, sponsored);
    const initial = balance();
    let c = await createExecutionCoordinator(config);
    const { executionId, sessionAddress, transactionCount } = c;
    expect(c.format ?? c.route).toBe(route);
    const abandoned = await c.prepareNextExecutionStep();
    c = await resumeProofExecution(config, executionId);
    await expect(c.submitExecutionStep(abandoned, [authority])).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    const step = await c.prepareNextExecutionStep();
    if (sponsored) await expect(c.submitExecutionStep(step, [authority])).rejects.toMatchObject({ code: "MISSING_REQUIRED_SIGNER" });
    crashAt("submitting");
    await expect(c.submitExecutionStep(step, await approve(step))).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    expect(c.entry.state.status).toBe("signed");
    expect(balance()).toBe(initial);
    c = await resumeProofExecution(config, executionId);
    crashAt("submitted");
    await expect(c.execute(approve)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    expect(c.entry.state.status).toBe("submitting");
    crashAt("confirmed");
    await expect(resumeProofExecution(config, executionId)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
    c = await resumeProofExecution(config, executionId);
    if (sessionAddress) {
      expect(c.entry.state.step).toBe("write");
      const write = await c.prepareNextExecutionStep();
      crashAt("created");
      await expect(c.submitExecutionStep(write, await approve(write))).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
      expect(c.entry.state.status).toBe("confirmed");
      c = await resumeProofExecution(config, executionId);
      expect(c.entry.proof?.completed).toHaveLength(2);
      await expect(
        c.execute(async (review) => {
          if (review.step === "finish") crashAt("confirmed");
          return approve(review);
        }),
      ).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
      expect(deployment().svm.getAccount(sessionAddress).exists).toBe(false);
      c = await resumeProofExecution(config, executionId);
    }
    expect(claimed()).toBe(true);
    expect(c.status).toBe("completed");
    expect(initial - balance()).toBe(fee * BigInt(transactionCount));
    const done = await resumeProofExecution(config, executionId);
    expect(done.status).toBe("completed");
    expect(
      await done.execute(async () => {
        throw new Error("unexpected new approval");
      }),
    ).toBe("completed");
    expect(initial - balance()).toBe(fee * BigInt(transactionCount));
  });
  it.each(["temporary", "incremental"] as const)("cancels %s with the original sponsor refund and never reopens", async (route) => {
    const { config, balance, claimed, approve, fee } = await setup(0, route, true);
    const initial = balance();
    const c = await createExecutionCoordinator(config);
    const open = await c.prepareNextExecutionStep();
    await c.submitExecutionStep(open, await approve(open));
    expect(balance()).toBeLessThan(initial - fee);
    await expect(
      c.cancelProofExecution(async () => {
        throw new Error("wallet closed");
      }),
    ).rejects.toThrow("wallet closed");
    const cancelling = await resumeProofExecution(config, c.executionId);
    expect(cancelling.entry.state.step).toBe("cancel");
    expect(await cancelling.cancelProofExecution(approve)).toBe("cancelled");
    expect(claimed()).toBe(false);
    expect(deployment().svm.getAccount(c.sessionAddress!).exists).toBe(false);
    expect(initial - balance()).toBe(2n * fee);
    const restored = await resumeProofExecution(config, c.executionId);
    expect(restored.status).toBe("cancelled");
    await expect(restored.prepareNextExecutionStep()).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  });
  it("rejects a missing active session and a substituted checkpoint before wallet review", async () => {
    for (const route of ["temporary", "checkpoint"] as const) {
      const { config, approve } = await setup(0, route, true);
      const c = await createExecutionCoordinator(config);
      if (route === "temporary") {
        const initial = await c.prepareNextExecutionStep();
        await c.submitExecutionStep(initial, await approve(initial));
      }
      const address = c.sessionAddress ?? config.sponsorship!.checkpoint!.address;
      const original = acct(deployment().svm, address);
      const data = Uint8Array.from(original.data);
      data[8] ^= 1;
      deployment().svm.setAccount({
        ...original,
        data,
        address,
        executable: false,
        space: BigInt(data.length),
        lamports: lamports(route === "temporary" ? 0n : original.lamports),
      });
      await expect(c.prepareNextExecutionStep()).rejects.toThrow();
    }
  });
  it("allows only approved cleanup after session expiry", async () => {
    const { config, approve, balance, fee, claimed } = await setup(0, "incremental", true);
    const initial = balance();
    const c = await createExecutionCoordinator(config);
    const open = await c.prepareNextExecutionStep();
    await c.submitExecutionStep(open, await approve(open));
    deployment().svm.warpToSlot(190n);
    const restored = await resumeProofExecution(config, c.executionId);
    await expect(restored.prepareNextExecutionStep()).rejects.toThrow("expired");
    expect(await restored.cancelProofExecution(approve)).toBe("cancelled");
    expect(claimed()).toBe(false);
    expect(initial - balance()).toBe(2n * fee);
  });
});
