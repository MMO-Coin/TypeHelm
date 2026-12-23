import {
  AccountRole,
  address,
  blockhash,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Instruction,
} from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { optimizeBatch, optimizeTransaction, planNextBatch } from "../../src/compute.js";

const key = (i: number) => getAddressDecoder().decode(new Uint8Array(32).fill(i));
const payer = key(1),
  programAddress = key(2),
  signer = key(3),
  first = key(4),
  second = key(5),
  third = key(6);
const keys = Array.from({ length: 6 }, (_, i) => key(10 + i));
const app = (n = 10, addresses: Address[] = []): Instruction => ({
  programAddress,
  data: new Uint8Array(n),
  accounts: addresses.map((address, i) => ({ address, role: i % 2 ? AccountRole.READONLY : AccountRole.WRITABLE })),
});
function table(addresses: Address[], extended = 1n, start = 0) {
  const data = Buffer.alloc(56 + 32 * addresses.length);
  data.writeUInt32LE(1);
  data.writeBigUInt64LE((1n << 64n) - 1n, 4);
  data.writeBigUInt64LE(extended, 12);
  data[20] = start;
  addresses.forEach((address, i) => data.set(getAddressEncoder().encode(address), 56 + 32 * i));
  return data;
}
const account = (bytes: Buffer) => ({
  owner: address("AddressLookupTab1e1111111111111111111111111"),
  executable: false,
  data: [bytes.toString("base64"), "base64"],
});
function connection(tables: unknown[] = [], err: unknown = null) {
  const getMultipleAccounts = vi.fn(() => ({ send: async () => ({ context: { slot: 10n }, value: tables }) }));
  const getRecentPrioritizationFees = vi.fn(() => ({
    send: async () => Array.from({ length: 5 }, (_, i) => ({ slot: 10n - BigInt(i), prioritizationFee: 2000n })),
  }));
  const getLatestBlockhash = vi.fn(() => ({
    send: async () => ({ context: { slot: 10n }, value: { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 100n } }),
  }));
  const simulateTransaction = vi.fn((wire: string, config: unknown) => ({ send: async () => ({ value: { err, unitsConsumed: 5000n, fee: 5011n } }) }));
  const rpc = { getMultipleAccounts, getLatestBlockhash, simulateTransaction, getRecentPrioritizationFees } as unknown as Parameters<
    typeof optimizeTransaction
  >[0];
  const decode = () => {
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(simulateTransaction.mock.calls[1]![0]));
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (msg.version !== 0) throw new Error("Expected v0");
    return msg;
  };
  return { rpc, simulateTransaction, getMultipleAccounts, getRecentPrioritizationFees, decode };
}
describe("address lookup tables", () => {
  it("uses the smaller pair of overlapping tables, keeps every signer and program static and quotes all writable accounts", async () => {
    const ctx = connection([
      account(table(keys.slice(0, 4))),
      account(table([payer, programAddress, signer, keys[0]!, keys[1]!, keys[4]!])),
      account(table([keys[2]!, keys[3]!, keys[5]!])),
    ]);
    const groups = [[app(5, [...keys, signer, payer])], [{ programAddress, accounts: [{ address: signer, role: AccountRole.WRITABLE_SIGNER }] }]];
    const plan = await optimizeTransaction(ctx.rpc, payer, groups.flat(), {
      lookupTables: [first, second, third, second],
      dynamicPriorityFee: {},
      maxPriorityFeeLamports: 20n,
    });
    expect(plan.lookup).toEqual({ tables: [second, third], loadedAccounts: 6, bytesSaved: 118, slot: 10n });
    expect(ctx.getMultipleAccounts).toHaveBeenCalledExactlyOnceWith([first, second, third], { commitment: "confirmed", encoding: "base64" });
    expect(ctx.getRecentPrioritizationFees).toHaveBeenCalledWith([payer, keys[0], keys[2], keys[4], signer]);
    expect(ctx.decode().staticAccounts).toEqual(expect.arrayContaining([payer, programAddress, signer]));
    expect(ctx.decode().addressTableLookups).toHaveLength(2);
    for (const call of ctx.simulateTransaction.mock.calls) expect(call[1]).toMatchObject({ minContextSlot: 10n });
    expect(groups[0]![0]!.accounts![0]).not.toHaveProperty("lookupTableAddress");
  });
  it("ignores an unprofitable table and uses only the prefix active in the extension slot", async () => {
    const ctx = connection([account(table(keys, 10n, 1))]);
    const plain = await optimizeTransaction(ctx.rpc, payer, [app(5, keys)], { lookupTables: [first] });
    expect(plain.lookup).toMatchObject({ loadedAccounts: 0, bytesSaved: 0, tables: [] });
    const warm = connection([account(table(keys, 10n, 2))]);
    const partial = await optimizeTransaction(warm.rpc, payer, [app(5, keys)], { lookupTables: [first] });
    expect(partial.lookup?.bytesSaved).toBe(28);
    expect(partial.wireBytes).toBe(plain.wireBytes - 28);
    expect(warm.decode().addressTableLookups?.[0]).toMatchObject({ writableIndexes: [0], readonlyIndexes: [1] });
  });
  it("rejects invalid, missing, executable, deactivating and future tables before simulation", async () => {
    const closed = table(keys);
    closed.writeBigUInt64LE(9n, 4);
    for (const bad of [
      null,
      { ...account(table(keys)), owner: programAddress },
      { ...account(table(keys)), executable: true },
      account(closed),
      account(table(keys, 11n)),
      account(table(keys, 10n, 7)),
      account(Buffer.alloc(58)),
      account(Buffer.alloc(56)),
    ]) {
      const ctx = connection([bad]);
      await expect(optimizeTransaction(ctx.rpc, payer, [app()], { lookupTables: [first] })).rejects.toThrow(/lookup table/i);
      expect(ctx.simulateTransaction).not.toHaveBeenCalled();
    }
  });
  it("checks the actual compressed message before rejecting an oversized original", async () => {
    const groups = [[app(500, keys)], [app(470)]];
    const ctx = connection([account(table(keys))]);
    await expect(optimizeBatch(ctx.rpc, payer, groups)).rejects.toThrow(/size|bytes/i);
    const batch = await optimizeBatch(ctx.rpc, payer, groups, { lookupTables: [first] });
    expect(batch.wireBytes).toBe(1232);
    expect(batch.wireBytes + batch.lookup!.bytesSaved).toBeGreaterThan(1232);
    await expect(optimizeBatch(ctx.rpc, payer, [[app(500, keys)], [app(471)]], { lookupTables: [first] })).rejects.toThrow(/1233/);
    expect(ctx.simulateTransaction).toHaveBeenCalledTimes(2);
  });
});
describe("next batch planning", () => {
  it("returns the largest fitting prefix with inseparable groups and exact size bounds", async () => {
    const ctx = connection();
    const groups = [[app(200), app(200)], [app(500)], [app(300)]];
    const firstTwo = await optimizeBatch(ctx.rpc, payer, groups.slice(0, 2));
    const plan = await planNextBatch(ctx.rpc, payer, groups, { maxWireBytes: firstTwo.wireBytes });
    expect(plan).toMatchObject({ groupCount: 2, remainingGroups: 1, groupOffsets: [0, 2], boundary: "bytes", wireBytes: firstTwo.wireBytes });
    const smaller = await planNextBatch(ctx.rpc, payer, groups, { maxWireBytes: firstTwo.wireBytes - 1 });
    expect(smaller).toMatchObject({ groupCount: 1, remainingGroups: 2, boundary: "bytes" });
    expect(smaller.instructions).toHaveLength(3);
    expect(ctx.getMultipleAccounts).not.toHaveBeenCalled();
    await expect(planNextBatch(ctx.rpc, payer, [[app(600), app(600)]])).rejects.toThrow(/First group/);
  });
  it("stops before privilege changes, account pressure and explicit group limits", async () => {
    const { rpc } = connection();
    const left = app(10, [key(11)]);
    const right = { programAddress, accounts: [{ address: key(11), role: AccountRole.READONLY }] };
    expect((await planNextBatch(rpc, payer, [[left], [right]])).boundary).toBe("privileges");
    expect((await planNextBatch(rpc, payer, [[left], [app()]], { maxGroups: 1 })).boundary).toBe("groups");
    expect(
      (
        await planNextBatch(rpc, payer, [
          [left],
          [
            app(
              10,
              Array.from({ length: 61 }, (_, i) => key(i + 60)),
            ),
          ],
        ])
      ).boundary,
    ).toBe("accounts");
    expect((await planNextBatch(rpc, payer, [[left], Array.from({ length: 63 }, () => app(0))])).boundary).toBe("instructions");
    await expect(planNextBatch(rpc, payer, [])).rejects.toThrow(/group/);
    await expect(planNextBatch(rpc, payer, [[app()]], { maxGroups: 0 })).rejects.toThrow(RangeError);
  });
  it("does not split or retry a failed simulation", async () => {
    const ctx = connection([account(table(keys))], "Slippage");
    await expect(planNextBatch(ctx.rpc, payer, [[app(5, keys)], [app(5)]], { lookupTables: [first] })).rejects.toMatchObject({ cause: "Slippage" });
    expect(ctx.simulateTransaction).toHaveBeenCalledTimes(1);
    expect(ctx.getMultipleAccounts).toHaveBeenCalledTimes(1);
  });
});
