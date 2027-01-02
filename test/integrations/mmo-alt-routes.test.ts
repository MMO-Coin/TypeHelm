import { AccountRole, getAddressEncoder, type Address } from "@solana/kit";
import { expect, it, vi } from "vitest";
import { bindLookupRoute, createTransactionCoordinator, reviewLookupRoute, type LookupRouteRpc } from "@typehelm/cli/execution";
import { estimateTransactionSize, withInstructionPolicy } from "@typehelm/cli/transactions";
import { transactionExample } from "../mmo-sdk.js";
import { reply } from "../execution-retry.js";
import { key } from "../proof-f2.js";

// Offline counterpart of the private D4 packet. Only the private worker
// executes MMO programs. This fixture checks the public SDK wire contract.
async function route() {
  const f = await transactionExample();
  const { options, methods, payer, control } = f;
  const ix = f.instructions[0];
  const keys = Array.from({ length: 11 }, (_, i) => key(i + 10));
  const useless = key(48),
    useful = key(49);
  const accounts = [ix.accounts[0], ...keys.map((address, i) => ({ address, role: i < 2 ? AccountRole.WRITABLE : AccountRole.READONLY }))];
  const base = withInstructionPolicy(
    { version: 0 as const, feePayer: payer.address, instructions: [{ ...ix, accounts, data: new Uint8Array(898) }] },
    { kind: "fixed-layout" },
  );
  const encoded = (entries: Address[]) => {
    const bytes = Buffer.alloc(56 + 32 * entries.length);
    bytes.writeUInt32LE(1);
    bytes.writeBigUInt64LE(2n ** 64n - 1n, 4);
    entries.forEach((a, i) => bytes.set(getAddressEncoder().encode(a), 56 + i * 32));
    return { owner: "AddressLookupTab1e1111111111111111111111111", executable: false, data: [bytes.toString("base64"), "base64"] };
  };
  const getMultipleAccounts = vi.fn((ids: Address[]) =>
    reply({
      context: { slot: methods.simulateTransaction.mock.calls.length ? 101n : 99n },
      value: ids.map((id) => encoded([payer.address, ix.programAddress, ...(id === useful ? keys : keys.slice(0, 1))])),
    }),
  );
  Object.assign(methods, { getMultipleAccounts });
  const bind = (ids: Address[]) => bindLookupRoute(options.rpc as unknown as LookupRouteRpc, base, ids, { expectedGenesisHash: options.operation.genesisHash });
  // Signed index order differs from the physical order in the table.
  control.loaded = { writable: keys.slice(0, 2), readonly: [...keys.slice(5), ...keys.slice(2, 5)] };
  return { ...f, bind, base, useful, useless, getMultipleAccounts };
}
it("fits the D4-sized v0 packet with one existing table and no table management transaction", async () => {
  const { options, approve, methods, control, base, bind, useful, useless, getMultipleAccounts } = await route();
  const request = await bind([useless, useful]);
  const original = estimateTransactionSize(base);
  const compressed = estimateTransactionSize(request);
  expect(original).toMatchObject({ fits: false, wireBytes: 1434 });
  expect(compressed).toMatchObject({ fits: true, wireBytes: 1127, lookupBytes: 45, lookupAccountCount: 11 });
  expect(original.wireBytes - compressed.wireBytes).toBe(307);
  const c = await createTransactionCoordinator({ ...options, request });
  const { transaction } = await c.prepareExecution();
  expect(reviewLookupRoute(transaction)?.tables).toEqual([useful]);
  expect(reviewLookupRoute(transaction)?.loadedAddresses).toEqual(control.loaded);
  expect(transaction.signerAddresses).toEqual([base.feePayer]);
  expect(await c.execute(approve)).toBe("completed");
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
  expect(approve).toHaveBeenCalledOnce();
  expect(Buffer.from(methods.sendTransaction.mock.calls[0][0], "base64")).toHaveLength(compressed.wireBytes);
  for (const [ids] of getMultipleAccounts.mock.calls.slice(1)) expect(ids).toEqual([useful]);
});
it("refuses an oversized packet when a table would only cover one eligible account", async () => {
  const { options, approve, methods, base, bind, useless } = await route();
  const request = await bind([useless]);
  expect(estimateTransactionSize(request)).toEqual(estimateTransactionSize(base));
  const c = await createTransactionCoordinator({ ...options, request });
  await expect(c.execute(approve)).rejects.toMatchObject({ code: "TRANSACTION_TOO_LARGE" });
  expect(methods.sendTransaction).not.toHaveBeenCalled();
  expect(approve).not.toHaveBeenCalled();
});
