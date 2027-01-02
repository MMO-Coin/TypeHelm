import { expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import * as sdk from "@typehelm/cli/execution";
import * as wallet from "@typehelm/cli/execution/wallet";
import * as node from "@typehelm/cli/execution/node";
import { assertIsolatedInstructions, withInstructionPolicy } from "@typehelm/cli/transactions";
import { executeProtectedBundle, recoverProtectedBundle } from "@typehelm/cli/execution/node";
import { transactionExample } from "../transaction-execution.js";
import { bundleExample } from "../execution-bundle.js";
import { key } from "../proof-f2.js";

it.each([0, 1] as const)("reopens a public v%i landing journal without a second approval or delivery", async (version) => {
  const f = await transactionExample(version);
  const factory = new IDBFactory();
  const open = () => wallet.openBrowserExecutionStore("adoption", { factory });
  const first = await open();
  const binding = await sdk.bindBusinessOperation(f.options.operation);
  const request = withInstructionPolicy(f.options.request, { kind: "isolated" });
  assertIsolatedInstructions(request.instructions);
  expect(() => assertIsolatedInstructions([...request.instructions, ...request.instructions])).toThrow();
  const options = { ...f.options, request, operation: binding };
  const policy = { pollIntervalMs: 1 };
  const recipient = binding.beneficiary;
  let visible = false;
  const verifyEffects = sdk.createEconomicVerifier(
    { operation: binding, feeLamports: 5000n, balances: [{ address: recipient, token: null, before: 6000n, delta: 4n }] },
    async (tx) =>
      visible
        ? {
            operation: binding,
            signature: tx.signature,
            slot: tx.slot,
            balances: [{ address: recipient, before: { amount: 6000n, token: null }, after: { amount: 6004n, token: null } }],
          }
        : null,
  );
  const c = await sdk.createLandingCoordinator({ ...options, verifyEffects, store: first }, policy);
  try {
    expect(await c.execute(f.approve)).toBe("pending");
  } finally {
    first.close();
  }
  const second = await open();
  try {
    const inspected: wallet.BrowserExecutionInspection = await wallet.inspectBrowserExecution(second, binding, c.executionId);
    expect(inspected.action).toBe("verify-receipt");
    visible = true;
    const recovered = await sdk.resumeLandingExecution({ ...options, verifyEffects, store: second }, c.executionId, policy);
    expect(recovered.status).toBe("completed");
    expect(f.approve).toHaveBeenCalledOnce();
    expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
  } finally {
    second.close();
  }
});

it.each([0, 1] as const)("keeps a public v%i protected bundle on the original relay across recovery", async (version) => {
  const f = await bundleExample(2, version);
  f.leases.close();
  const { workerId, rpc, groups, policy, tip, verifyEffects } = f.options;
  let sends = 0,
    approvals = 0;
  const options: node.ProtectedBundleOptions = {
    workerId,
    rpc,
    groups,
    policy,
    tip,
    verifyEffects,
    leases: f.file.track(await node.openSqliteLeaseStore(f.file.path)),
    simulateBundle: async (review) => (review.members.length === 2 ? "verified" : "mismatch"),
    relay: {
      channel: "offline",
      atomic: true,
      async send(query, packets) {
        sends++;
        f.state.block = [...query.signatures];
        query.signatures.forEach((sig, i) => f.state.history.set(sig, packets[i]));
        return { ...query, status: "accepted", receiptId: "id" };
      },
      async lookup(query) {
        return { ...query, status: "landed", slot: f.state.slot, receiptId: "id" };
      },
    },
  };
  f.state.visible = 1;
  const approve: sdk.ApproveBundle = async (review) => {
    approvals++;
    return review.members.map(() => [f.payer]);
  };
  const result: sdk.BundleResult = await executeProtectedBundle(options, approve);
  expect(result.status).toBe("pending");
  f.state.visible = 2;
  expect((await recoverProtectedBundle({ ...options, leases: f.file.track(await node.openSqliteLeaseStore(f.file.path)) })).status).toBe("completed");
  expect(sends).toBe(1);
  expect(approvals).toBe(1);
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
});
it("checks bindings, lease inputs, wallet review snapshots and runtime boundaries", async () => {
  const f = await transactionExample();
  const b = await sdk.bindBusinessOperation(f.options.operation);
  expect(() => sdk.assertSameOperation({ ...b, beneficiary: key(6) }, b)).toThrow();
  expect(() => node.assertLeaseParameters(b.operationId, "", 0)).toThrow();
  const effects = wallet.snapshotWalletEffects({ tokenAmounts: [], minimumOutput: null, expectedBalanceChanges: [] });
  expect(Object.isFrozen(effects.expectedBalanceChanges)).toBe(true);
  for (const api of [wallet, sdk])
    for (const name of ["openSqliteLeaseStore", "executeProtectedBundle", "reservationDrivers", "liveApproval"]) expect(api).not.toHaveProperty(name);
});
