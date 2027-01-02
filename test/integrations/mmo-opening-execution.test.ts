import { expect, it } from "vitest";
import { createTransactionCoordinator as create } from "@typehelm/cli/execution";
import { transactionExample } from "../mmo-sdk.js";

it.each([0, 1] as const)("requires observed v%i escrow release before closing a partial refund", async (version) => {
  const { options, verifyEffects, approve, methods } = await transactionExample(version);
  verifyEffects.mockResolvedValueOnce("unknown");
  const refund = await create(options);
  expect(await refund.execute(approve)).toBe("pending");
  expect(await refund.reconcileExecution()).toBe("completed");
  await expect(create(options)).rejects.toMatchObject({ code: "OPERATION_ALREADY_BOUND" });
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
});
