import { expect, it } from "vitest";
import { createTransactionCoordinator as create } from "@typehelm/cli/execution";
import { transactionExample } from "../mmo-sdk.js";

it.each([0, 1] as const)("disputes a v%i treasury balance mismatch without paying twice", async (version) => {
  const { options, verifyEffects, approve, methods } = await transactionExample(version);
  verifyEffects.mockResolvedValue("mismatch");
  const input = { ...options, operation: { ...options.operation, action: "settle-fees" } };
  const c = await create(input);
  expect(await c.execute(approve)).toBe("disputed");
  await expect(create(input)).rejects.toThrow();
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
});
