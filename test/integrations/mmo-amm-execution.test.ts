import { expect, it } from "vitest";
import { createTransactionCoordinator as create } from "@typehelm/cli/execution";
import { transactionExample } from "../mmo-sdk.js";

it.each([0, 1] as const)("binds both v%i trade directions independently and preserves quoted data", async (version) => {
  const { store } = await transactionExample(version);
  for (const [side, action] of ["buy", "sell"].entries()) {
    const { options, approve, methods, instructions } = await transactionExample(version);
    const data = Uint8Array.of(side, 100, 95);
    const trade = await create({
      ...options,
      store,
      operation: { ...options.operation, action },
      request: { ...options.request, instructions: [{ ...instructions[0], data }] },
    });
    data[2] = 0;
    const review = await trade.prepareExecution();
    expect([...review.instructions[0].data!]).toEqual([side, 100, 95]);
    expect(await trade.submitExecution(review, await approve())).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  }
});
