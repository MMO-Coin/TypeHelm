import { expect, it } from "vitest";
import { createTransactionCoordinator as create } from "@typehelm/cli/execution";
import { transactionExample } from "../mmo-sdk.js";

it.each([0, 1] as const)("prevents redirected v%i LP withdrawals after a deposit", async (version) => {
  const { store } = await transactionExample(version);
  for (const action of ["deposit", "withdraw"]) {
    const { options, approve, payer, methods } = await transactionExample(version);
    const operation = { ...options.operation, action };
    const c = await create({ ...options, store, operation });
    await expect(create({ ...options, store, operation: { ...operation, beneficiary: payer.address } })).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
    expect(await c.execute(approve)).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  }
});
