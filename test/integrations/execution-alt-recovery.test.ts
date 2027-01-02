import { readFileSync } from "node:fs";
import { AccountRole, getAddressEncoder, type Address } from "@solana/kit";
import { it, expect, vi } from "vitest";
import {
  bindLookupRoute,
  createTransactionCoordinator as create,
  resumeTransactionExecution as resume,
  reviewLookupRoute,
  type LookupRouteRpc,
} from "@typehelm/cli/execution";
import { estimateTransactionSize, withInstructionPolicy } from "@typehelm/cli/transactions";
import { transactionExample } from "../mmo-sdk.js";
import { key } from "../proof-f2.js";
import { reply } from "../execution-retry.js";

const vector = JSON.parse(readFileSync(new URL("../fixtures/adoption/lookup-routes.json", import.meta.url), "utf8")) as {
  tables: { id: number; keys: number[] }[];
  accounts: number[];
  writable: number[];
  readonly: number[];
  entries: [number, number, number, boolean][];
  lookupBytes: number;
  staticWireBytes: number;
  wireBytes: number;
};
async function example() {
  const f = await transactionExample();
  const { options, methods, control, payer } = f;
  const tables = vector.tables.map((t) => key(t.id));
  const state = {
    slot: 100n,
    owner: "AddressLookupTab1e1111111111111111111111111",
    deactivation: 2n ** 64n - 1n,
    extended: 1n,
    keys: vector.tables.map((t) => t.keys.map(key)),
  };
  const getMultipleAccounts = vi.fn((ids: Address[]) =>
    reply({
      context: { slot: state.slot },
      value: ids.map((id) => {
        const keys = state.keys[tables.indexOf(id)];
        const data = Buffer.alloc(56 + 32 * keys.length);
        data.writeUInt32LE(1);
        data.writeBigUInt64LE(state.deactivation, 4);
        data.writeBigUInt64LE(state.extended, 12);
        keys.forEach((a, i) => data.set(getAddressEncoder().encode(a), 56 + 32 * i));
        return { owner: state.owner, executable: false, data: [data.toString("base64"), "base64"] };
      }),
    }),
  );
  Object.assign(methods, { getMultipleAccounts });
  const rpc = options.rpc as unknown as LookupRouteRpc;
  const settings = { expectedGenesisHash: options.operation.genesisHash };
  const ix = {
    ...f.instructions[0],
    accounts: [
      f.instructions[0].accounts[0],
      ...vector.accounts.map((n) => ({ address: key(n), role: vector.writable.includes(n) ? AccountRole.WRITABLE : AccountRole.READONLY })),
    ],
  };
  const base = withInstructionPolicy({ version: 0 as const, feePayer: payer.address, instructions: [ix] }, { kind: "fixed-layout" });
  const request = await bindLookupRoute(rpc, base, tables, settings);
  state.slot = 101n;
  control.loaded = { writable: vector.writable.map(key), readonly: vector.readonly.map(key) };
  const input = { ...options, request, submission: { ...options.submission, maxAttempts: 1 } };
  return { ...f, input, base, request, settings, tables, state, rpc, getMultipleAccounts };
}

it("pins indexes across two tables and verifies exact wire overhead", async () => {
  const { input, base, request, approve, methods } = await example();
  expect(estimateTransactionSize(base).wireBytes).toBe(vector.staticWireBytes);
  expect(estimateTransactionSize(request)).toMatchObject({ lookupBytes: vector.lookupBytes, wireBytes: vector.wireBytes, lookupAccountCount: 4 });
  const c = await create(input);
  const review = await c.prepareExecution();
  const route = reviewLookupRoute(review.transaction)!;
  expect(route.entries).toEqual(vector.entries.map(([table, index, address, writable]) => ({ table: key(table), index, address: key(address), writable })));
  expect(route.loadedAddresses).toEqual({ writable: vector.writable.map(key), readonly: vector.readonly.map(key) });
  expect(await c.execute(approve)).toBe("completed");
  expect(Buffer.from(methods.sendTransaction.mock.calls[0][0], "base64")).toHaveLength(vector.wireBytes);
});
it.each(["changed", "stale", "inactive", "warmup", "owner", "missing"] as const)("stops a table with a %s state before a signer runs", async (issue) => {
  const { input, payer, state, methods } = await example();
  const c = await create(input);
  const review = await c.prepareExecution();
  if (issue === "changed") state.keys[0][2] = key(9);
  if (issue === "stale") state.slot = 100n;
  if (issue === "inactive") state.deactivation = 105n;
  if (issue === "warmup") state.extended = state.slot;
  if (issue === "owner") state.owner = key(60);
  if (issue === "missing") Reflect.deleteProperty(methods, "getMultipleAccounts");
  const signTransactions = vi.fn(payer.signTransactions);
  await expect(c.submitExecution(review, [{ ...payer, signTransactions }])).rejects.toMatchObject({ code: "INVALID_LOOKUP_TABLE" });
  expect(signTransactions).not.toHaveBeenCalled();
  expect(methods.sendTransaction).not.toHaveBeenCalled();
});
it("allows append-only growth and recovers from historical evidence after the live table disappears", async () => {
  const { input, approve, state, control, methods, getMultipleAccounts } = await example();
  const c = await create(input);
  await c.prepareExecution();
  state.keys[0].push(key(9));
  const original = control.loaded;
  control.loaded = undefined;
  expect(await c.execute(approve)).toBe("pending");
  getMultipleAccounts.mockClear();
  state.keys = [];
  expect((await resume(input, c.executionId)).status).toBe("pending");
  control.loaded = original;
  expect((await resume(input, c.executionId)).status).toBe("completed");
  expect(getMultipleAccounts).not.toHaveBeenCalled();
  expect(approve).toHaveBeenCalledOnce();
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
});
it.each(["order", "roles", "duplicate", "index"] as const)("disputes contradictory historical %s evidence", async (issue) => {
  const { input, approve, control, verifyEffects } = await example();
  const c = await create(input);
  const loaded = control.loaded!;
  if (issue === "order") loaded.writable.reverse();
  if (issue === "roles") [loaded.writable, loaded.readonly] = [loaded.readonly, loaded.writable];
  if (issue === "duplicate") loaded.writable[0] = loaded.readonly[0];
  if (issue === "index") loaded.readonly[0] = key(10);
  expect(await c.execute(approve)).toBe("disputed");
  expect(verifyEffects).not.toHaveBeenCalled();
});
it("rejects a changed or dropped binding on restart", async () => {
  const { input, request, approve } = await example();
  const c = await create(input);
  await c.execute(approve);
  const { lookupBinding, ...legacy } = request;
  expect(lookupBinding).toBeTruthy();
  await expect(resume({ ...input, request: legacy }, c.executionId)).rejects.toMatchObject({ code: "OPERATION_MISMATCH" });
  request.lookupSnapshot.tables[0].keys.reverse();
  await expect(resume(input, c.executionId)).rejects.toMatchObject({ code: "INVALID_LOOKUP_TABLE" });
});
it("rejects duplicate table IDs and v1 requests without a table read", async () => {
  const { base, tables, rpc, settings, getMultipleAccounts } = await example();
  getMultipleAccounts.mockClear();
  for (const attempt of [bindLookupRoute(rpc, base, [tables[0], tables[0]], settings), bindLookupRoute(rpc, { ...base, version: 1 }, tables, settings)])
    await expect(attempt).rejects.toMatchObject({ code: "INVALID_LOOKUP_TABLE" });
  expect(getMultipleAccounts).not.toHaveBeenCalled();
});
