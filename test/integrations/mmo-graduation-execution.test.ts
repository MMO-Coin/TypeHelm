import { expect, it } from "vitest";
import { createTransactionCoordinator as create } from "@typehelm/cli/execution";
import { transactionExample } from "../mmo-sdk.js";

it.each([0, 1] as const)("keeps v%i final purchase and late claim distinct and single use", async (version) => {
  const { store } = await transactionExample(version);
  const ids = new Set<string>();
  for (const action of ["launch-buy", "claim-opening"]) {
    const { options, approve, methods } = await transactionExample(version);
    const input = { ...options, store, operation: { ...options.operation, action } };
    const c = await create(input);
    ids.add(c.operationId);
    expect(await c.execute(approve)).toBe("completed");
    await expect(create(input)).rejects.toMatchObject({ code: "OPERATION_ALREADY_BOUND" });
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  }
  expect(ids.size).toBe(2);
});
