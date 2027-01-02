import { expect, it } from "vitest";
import { createTransactionCoordinator as create } from "@typehelm/cli/execution";
import { transactionExample } from "../mmo-sdk.js";

it.each([0, 1] as const)("rejects v%i second-hop simulation failure before signing either leg", async (version) => {
  const { options, instructions, approve, methods } = await transactionExample(version);
  methods.simulateTransaction.mockImplementation(
    () =>
      ({
        send: async () => ({
          context: { slot: 101n },
          value: { err: { InstructionError: [1, { Custom: 6001 }] }, fee: 5000n, unitsConsumed: 1000n, loadedAccountsDataSize: 1000 },
        }),
      }) as never,
  );
  const route = await create({
    ...options,
    operation: { ...options.operation, action: "route" },
    request: { ...options.request, instructions: [...instructions, { ...instructions[0], data: Uint8Array.of(2) }] },
  });
  await expect(route.execute(approve)).rejects.toMatchObject({ code: "SIMULATION_FAILED" });
  expect(approve).not.toHaveBeenCalled();
  expect(methods.sendTransaction).not.toHaveBeenCalled();
});
