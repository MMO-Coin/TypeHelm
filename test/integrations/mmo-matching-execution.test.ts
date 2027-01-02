import { expect, it } from "vitest";
import { createTransactionCoordinator as create } from "@typehelm/cli/execution";
import { transactionExample } from "../mmo-sdk.js";

it.each([0, 1] as const)("checks v%i batch capacity before wallet approval", async (version) => {
  const { options, instructions, approve, methods } = await transactionExample(version);
  const batch = await create({
    ...options,
    operation: { ...options.operation, action: "batch" },
    request: { ...options.request, instructions: [{ ...instructions[0], data: new Uint8Array(1250) }] },
  });
  if (version === 0) {
    await expect(batch.execute(approve)).rejects.toMatchObject({ code: "TRANSACTION_TOO_LARGE" });
    expect(approve).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  } else {
    expect(await batch.execute(approve)).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
  }
});
