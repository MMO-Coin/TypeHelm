import { expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import * as sdk from "@typehelm/cli/execution";
import * as wallet from "@typehelm/cli/execution/wallet";
import * as node from "@typehelm/cli/execution/node";
import { transactionExample } from "../transaction-execution.js";

it.each([0, 1] as const)("resumes a v%i transaction via the public exports", async (version) => {
  const { options, approve, methods } = await transactionExample(version);
  const factory = new IDBFactory();
  const open = () => wallet.openBrowserExecutionStore("sdk", { factory });
  const store = await open();
  const started = await sdk.createTransactionCoordinator({ ...options, store });
  expect(await started.execute(approve)).toBe("completed");
  store.close();
  const reopened = await open();
  try {
    const input = { ...options, store: reopened };
    const resumed = await sdk.resumeTransactionExecution(input, started.executionId);
    expect(await resumed.execute(approve)).toBe("completed");
    expect(approve).toHaveBeenCalledOnce();
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    await expect(sdk.createTransactionCoordinator(input)).rejects.toMatchObject({ code: "OPERATION_ALREADY_BOUND" });
  } finally {
    reopened.close();
  }
});
it("separates public wallet and Node helpers from private delivery capabilities", () => {
  for (const name of ["resumeProtectedTransaction", "liveApproval", "takeAuthorizedPacket", "database", "openIndexedRows"])
    for (const api of [sdk, wallet, node]) expect(api).not.toHaveProperty(name);
  expect(node.createKeeper).toBeTypeOf("function");
  expect(wallet.executeWalletTransaction).toBeTypeOf("function");
  expect(sdk.createExecutionEvidence).toBeTypeOf("function");
  expect(sdk.executeAuthorizedTransaction).toBeTypeOf("function");
  expect(sdk).not.toHaveProperty("openSqliteStorage");
});
