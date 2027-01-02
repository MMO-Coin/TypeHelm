import { expect, it } from "vitest";
import { createTransactionCoordinator as create } from "@typehelm/cli/execution";
import { transactionExample } from "../mmo-sdk.js";

it.each([0, 1] as const)("admits one v%i keeper for the same oracle observation", async (version) => {
  const { options, approve, methods } = await transactionExample(version);
  const input = { ...options, operation: { ...options.operation, action: "refresh-venues" } };
  const poll = async () => (await create(input)).execute(approve);
  const results = await Promise.allSettled([poll(), poll()]);
  expect(results.filter((r) => r.status === "fulfilled")).toMatchObject([{ value: "completed" }]);
  expect(results.filter((r) => r.status === "rejected")).toMatchObject([{ reason: { code: "OPERATION_ALREADY_BOUND" } }]);
  expect(approve).toHaveBeenCalledOnce();
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
});
