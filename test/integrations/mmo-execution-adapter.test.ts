import { expect, it, vi } from "vitest";
import { createMmoAdapter } from "../../scripts/mmo-adapter.ts";
import { openSqliteKeeperStore } from "@typehelm/cli/execution/node";
import { transactionExample } from "../mmo-sdk.js";
import type { Base64EncodedWireTransaction } from "@solana/kit";
import type { EvidenceReaders, PermitStore, ProtectedRelay, RelayQuery, RelayReceipt } from "@typehelm/cli/execution";
import { historyExample } from "../execution-history.js";
import { leaseFile } from "../execution-lease.js";
import { key } from "../proof-f2.js";

async function fixture() {
  const { path, track } = leaseFile();
  const open = async (worker: string, create = false) => {
    const store = track(await openSqliteKeeperStore(path, { create }));
    return { store, adapter: createMmoAdapter(store, worker) };
  };
  return { ...(await open("first", true)), open };
}
it.each([0, 1] as const)("keeps a v%i performed operation bound after reopening SQLite", async (version) => {
  const { adapter, open, store } = await fixture();
  const f = await transactionExample(version);
  const job = { ...f.options, approve: f.approve };
  expect(await adapter.perform(job)).toBe("completed");
  store.close();
  const next = await open("next");
  await expect(next.adapter.perform(job)).rejects.toThrow();
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
  expect(f.approve).toHaveBeenCalledOnce();
});
it("fences a second worker and scopes oracle reservations to the market, feed and epoch", async () => {
  const { adapter, open } = await fixture();
  const other = (await open("second")).adapter;
  const { operation } = (await transactionExample()).options;
  const first = await adapter.reserve(operation);
  expect(first).toBeTruthy();
  expect(await other.reserve(operation)).toBeNull();
  const oracle = await adapter.reserveOracle(operation, key(64), 7n);
  expect(oracle).toBeTruthy();
  expect(await other.reserveOracle(operation, key(64), 7n)).toBeNull();
  for (const [market, feed, epoch] of [
    [operation.scope, key(64), 8n],
    [key(50), key(64), 7n],
    [operation.scope, key(65), 7n],
  ] as const) {
    const distinct = await other.reserveOracle({ ...operation, scope: market }, feed, epoch);
    expect(distinct).toBeTruthy();
    distinct!.release();
  }
  oracle!.release();
  first!.release();
});
it.each([true, false])("routes eligible=%s work through a bounded keeper poll", async (eligible) => {
  const { adapter } = await fixture();
  const f = await transactionExample();
  const predicate = vi.fn(async () => eligible);
  expect(await adapter.schedule({ ...f.options, approve: f.approve }, predicate)).toBe(eligible ? "completed" : "blocked");
  expect(predicate).toHaveBeenCalled();
  expect(f.methods.sendTransaction).toHaveBeenCalledTimes(eligible ? 1 : 0);
});
it("keeps a pre-signed packet in external custody and limits delivery to its original relay", async () => {
  const { adapter, open, store } = await fixture();
  const f = await transactionExample();
  let packet: Base64EncodedWireTransaction | null = null;
  let time = 90n;
  const now = () => time;
  const custody = {
    async save(_, wire) {
      packet = wire;
    },
    take: vi.fn(async () => {
      const wire = packet;
      packet = null;
      return wire;
    }),
  } satisfies PermitStore;
  const receipt = (query: RelayQuery): RelayReceipt => ({ ...query, receiptId: "receipt-1", status: "accepted" });
  const land = f.methods.sendTransaction.getMockImplementation()!;
  const relay = {
    channel: "protected-a",
    send: vi.fn(async (query: RelayQuery, wire: Base64EncodedWireTransaction) => {
      await land(wire).send();
      return receipt(query);
    }),
    lookup: async (query) => receipt(query),
  } satisfies ProtectedRelay;
  const access = { store: custody, now };
  const job = { ...f.options, approve: f.approve };
  const ref = await adapter.authorizeSplit(job, relay, { notBefore: 100n, expiresAt: 105n }, custody, now);
  expect(relay.send).not.toHaveBeenCalled();
  store.close();
  const next = (await open("second")).adapter;
  time = 100n;
  await expect(next.relay(job, { ...relay, channel: "other" }, ref, access)).rejects.toThrow();
  expect(custody.take).not.toHaveBeenCalled();
  expect((await next.relay(job, relay, ref, access)).status).toBe("completed");
  expect((await next.relay(job, relay, ref, access)).status).toBe("completed");
  expect(custody.take).toHaveBeenCalledOnce();
  expect(relay.send).toHaveBeenCalledOnce();
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
});
it("rechecks wallet history against the same operation without another send", async () => {
  const { adapter } = await fixture();
  const f = await historyExample();
  const readers: EvidenceReaders = {
    rpc: f.readers.rpc,
    verifyRecord: f.verifyRecord,
    readEffects: async (query) => [
      {
        ...query,
        authority: f.options.authority,
        authorityGeneration: f.options.authorityGeneration,
        beneficiary: f.options.operation.beneficiary,
        changes: f.policy.changes,
      },
    ],
  };
  const job = { ...f.options, approve: f.approve };
  expect((await adapter.walletHistory(job, f.policy, readers)).status).toBe("unresolved");
  expect(await adapter.perform(job)).toBe("completed");
  expect(await adapter.walletHistory(job, f.policy, readers)).toMatchObject({ status: "verified", level: "E5" });
  f.source.conflict = true;
  expect((await adapter.walletHistory(job, f.policy, readers)).status).toBe("disputed");
  expect(f.methods.sendTransaction).toHaveBeenCalledOnce();
});
