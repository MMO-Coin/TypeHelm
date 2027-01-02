import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createTransactionCoordinator as create, resumeTransactionExecution } from "@typehelm/cli/execution";
import { decodeTransaction, withInstructionPolicy, signPreparedTransaction, submitAndConfirmTransaction } from "@typehelm/cli/transactions";
import { transactionExample } from "../mmo-sdk.js";
import { checkPublicWorkloads } from "../../scripts/mmo-workloads.ts";

it.each([0, 1] as const)("submits a single v%i refresh and recovers it without a second approval", async (version) => {
  const { options, methods, approve, control, verifyEffects } = await transactionExample(version);
  const request = withInstructionPolicy(options.request, { kind: "isolated" });
  const input = { ...options, submission: { ...options.submission, maxAttempts: 1 }, operation: { ...options.operation, action: "refresh-venues" }, request };
  const coordinator = await create(input);
  control.hide = true;
  expect(await coordinator.execute(approve)).toBe("pending");
  const sent = decodeTransaction(methods.sendTransaction.mock.calls[0][0]);
  expect(sent.version).toBe(version);
  expect(sent.instructions).toHaveLength(1);
  expect(sent.instructions[0].programAddress).toBe(request.instructions[0].programAddress);
  expect(sent.instructions[0].data).toEqual(request.instructions[0].data);
  expect(sent.transactionConfig?.computeUnitLimit).toBe(version === 1 ? 55000 : undefined);
  expect(methods.simulateTransaction).toHaveBeenCalledTimes(2);
  await expect(resumeTransactionExecution({ ...input, request: options.request }, coordinator.executionId)).rejects.toMatchObject({
    code: "OPERATION_MISMATCH",
  });
  control.hide = false;
  const resumed = await resumeTransactionExecution(input, coordinator.executionId);
  expect(resumed.status).toBe("completed");
  expect(resumed.budget.networkFeeLamports).toBe(5000n);
  expect(approve).toHaveBeenCalledOnce();
  expect(verifyEffects).toHaveBeenCalledOnce();
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
});

it("rebroadcasts only identical bytes when the approved retry policy permits it", async () => {
  const { options, methods, approve, control } = await transactionExample();
  const request = withInstructionPolicy(options.request, { kind: "isolated" });
  const coordinator = await create({ ...options, request, submission: { ...options.submission, maxAttempts: 2 } });
  control.hide = true;
  expect(await coordinator.execute(approve)).toBe("pending");
  expect(methods.sendTransaction).toHaveBeenCalledTimes(2);
  expect(methods.sendTransaction.mock.calls[0][0]).toBe(methods.sendTransaction.mock.calls[1][0]);
  expect(approve).toHaveBeenCalledOnce();
});

it("rejects an injected application instruction before approval or dispatch", async () => {
  const { options, methods, instructions } = await transactionExample();
  const request = withInstructionPolicy(options.request, { kind: "isolated" });
  await expect(create({ ...options, request: { ...request, instructions: [...instructions, ...instructions] } })).rejects.toThrow(/exactly one/);
  expect(methods.getLatestBlockhash).not.toHaveBeenCalled();
  expect(methods.sendTransaction).not.toHaveBeenCalled();
});

it("keeps the protected channel bound on an isolated execution", async () => {
  const { options, methods, approve } = await transactionExample();
  const request = withInstructionPolicy(options.request, { kind: "isolated", protectedChannel: "oracle" });
  await expect(create({ ...options, request })).rejects.toThrow(/approved protected channel/);
  const send = vi.fn(async (wire: string) => methods.sendTransaction(wire).send());
  const submission = { ...options.submission, delivery: { kind: "protected" as const, send } };
  await expect(create({ ...options, submission, request, protectedChannel: "other" })).rejects.toThrow(/approved protected channel/);
  const coordinator = await create({ ...options, submission, request, protectedChannel: "oracle" });
  expect(await coordinator.execute(approve)).toBe("completed");
  expect(send).toHaveBeenCalledOnce();
});
it("blocks direct public submission of a protected review", async () => {
  const { options, methods, payer } = await transactionExample();
  const request = withInstructionPolicy(options.request, { kind: "protected", protectedChannel: "keeper" });
  const delivery = { kind: "protected" as const, send: vi.fn() };
  const coordinator = await create({ ...options, request, protectedChannel: "keeper", submission: { ...options.submission, delivery } });
  const { transaction } = await coordinator.prepareExecution();
  const signed = await signPreparedTransaction(transaction, [payer]);
  await expect(submitAndConfirmTransaction(transaction, signed, { rpcEvidence: options.submission.rpcEvidence })).rejects.toMatchObject({
    code: "SUBMISSION_REJECTED",
  });
  expect(methods.sendTransaction).not.toHaveBeenCalled();
  expect(delivery.send).not.toHaveBeenCalled();
});

it.each(["d7742415b9ea86f9814a621fdd6a1c51f41c840af78e0c861ba7a241f88646cb", "092d652582b86abbca45708d4cbf1c98c8b1f74da73a3074d97a7c2afd209817"])(
  "allows only the v0 refresh outcome change against the frozen replay for %s",
  (input) => {
    const reference = JSON.parse(readFileSync(new URL("../fixtures/adoption/mmo-workloads.json", import.meta.url), "utf8"));
    const report = structuredClone(reference);
    report.input = input;
    expect(() => checkPublicWorkloads(report, reference)).toThrow(/per-action/);
    const v0 = report.matrix[0];
    delete v0.rejected["refresh-venues"];
    v0.completed["refresh-venues"] = 1;
    expect(checkPublicWorkloads(report, reference).sameInput).toBe(false);
    v0.completed.buy++;
    expect(() => checkPublicWorkloads(report, reference)).toThrow(/per-action/);
    expect(reference.matrix[0].rejected["refresh-venues"]).toBe(1);
  },
);
