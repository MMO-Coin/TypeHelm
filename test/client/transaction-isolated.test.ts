import { address, blockhash, compileTransaction, type Instruction } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import {
  buildTransactionMessage,
  decodeTransaction,
  estimateTransactionResources,
  estimateTransactionSize,
  prepareTransaction,
  withInstructionPolicy as bind,
  type TransactionPreparationRpc,
} from "../../src/transactions.js";
import { BUDGET } from "../../src/batch-layout.js";
import { key } from "../proof-f2.js";

const lifetime = { blockhash: blockhash(key(15)), lastValidBlockHeight: 700n };
const options = { expectedGenesisHash: key(11) };
const ix = { programAddress: address(key(2)), data: Uint8Array.of(7) };
const v0 = { version: 0, feePayer: address(key(1)), instructions: [ix] } as const;
const v1 = { ...v0, version: 1 } as const;
const isolated = { kind: "isolated" } as const;
function budget(tag: number, value: number): Instruction {
  const data = new Uint8Array(tag === 3 ? 9 : 5);
  data[0] = tag;
  new DataView(data.buffer).setUint32(1, value, true);
  return { programAddress: address(BUDGET), data };
}
const limit = budget(2, 100000);
const price = budget(3, 1000);
function bank(unitsConsumed = 50000n, fees = [5000n, 5000n]) {
  const reply = (value: unknown) => ({ send: async () => value });
  const response = (value: unknown) => reply({ context: { slot: 100n }, value });
  const wires: string[] = [];
  const simulateTransaction = vi.fn((wire: string) => {
    wires.push(wire);
    return response({ err: null, unitsConsumed, fee: fees[wires.length - 1], loadedAccountsDataSize: 64000 });
  });
  const rpc = {
    simulateTransaction,
    getGenesisHash: () => reply(options.expectedGenesisHash),
    getAccountInfo: () => response({ owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] }),
    getLatestBlockhash: () => response(lifetime),
  } as unknown as TransactionPreparationRpc;
  return { rpc, wires };
}

describe("reviewed transaction layouts", () => {
  it.each([v0, v1])("retains standard v$version simulated and prepared bytes", async (request) => {
    const a = bank(),
      b = bank();
    const plain = await prepareTransaction(a.rpc, request, options);
    const marked = await prepareTransaction(b.rpc, bind(request, { kind: "standard" }), options);
    expect(a.wires).toEqual(b.wires);
    expect(plain).toEqual(marked);
  });
  it("sizes and simulates isolated v0 without adding a budget on either pass", async () => {
    const request = bind(v0, isolated);
    const { rpc, wires } = bank();
    const result = await prepareTransaction(rpc, request, options);
    expect(result.resources).toMatchObject({ computeUnitLimit: 200000, priorityFeeLamports: 0n });
    expect(result.messageBytes).toEqual(compileTransaction(buildTransactionMessage(v0, lifetime)).messageBytes);
    expect(estimateTransactionSize(request)).toEqual(result.size);
    expect(wires).toHaveLength(2);
    expect(wires[0]).toBe(wires[1]);
    expect(decodeTransaction(wires[0]).instructions).toHaveLength(1);
  });
  it("rejects a second instruction, a lone budget, and injected fields before RPC", async () => {
    for (const request of [v0, v1]) {
      for (const instructions of [[], [ix, ix], [limit], [ix, price]]) expect(() => bind({ ...request, instructions }, isolated)).toThrow(/exactly one/);
    }
    for (const field of [
      { heapBytes: 32768 },
      { microLamportsPerCU: 0n },
      { microLamportsPerCU: 5n },
      { computeUnitLimit: 1000 },
      { loadedAccountsDataSizeLimit: 1000 },
    ])
      expect(() => bind({ ...v0, ...field }, isolated)).toThrow(/conflicts/);
    expect(() => bind(v0, { ...isolated, requirePriorityFee: true })).toThrow(/requirePriorityFee/);
    const injected = { ...bind(v0, isolated), instructions: [ix, limit] };
    expect(() => estimateTransactionSize(injected)).toThrow(/exactly one/);
    expect(() => buildTransactionMessage(injected, lifetime)).toThrow(/exactly one/);
    const { rpc, wires } = bank();
    await expect(prepareTransaction(rpc, injected, options)).rejects.toThrow(/exactly one/);
    expect(wires).toHaveLength(0);
  });
  it("rejects ceilings and requested headroom that cannot fit the implicit budget", async () => {
    const request = bind(v0, isolated);
    for (const field of [{ maxUnits: 100000 }, { maxLoadedAccountsDataBytes: 64000 }]) {
      const { rpc, wires } = bank();
      await expect(prepareTransaction(rpc, request, { ...options, ...field })).rejects.toMatchObject({ code: "INVALID_RESOURCE_CONFIG" });
      expect(wires).toHaveLength(0);
    }
    for (const units of [190000n, 200001n]) {
      const { rpc, wires } = bank(units);
      await expect(prepareTransaction(rpc, request, options)).rejects.toThrow();
      expect(wires).toHaveLength(1);
    }
  });
  it("uses v1 config for an isolated priority bid with no extra instructions", async () => {
    const request = bind({ ...v1, priorityFeeLamports: 42n, heapBytes: 65536 }, { ...isolated, requirePriorityFee: true });
    const { rpc, wires } = bank(50000n, [5000n, 5042n]);
    const result = await prepareTransaction(rpc, request, options);
    expect(result.resources).toMatchObject({ priorityFeeLamports: 42n, computeUnitLimit: 55000, loadedAccountsDataSizeLimit: 64000, heapBytes: 65536 });
    for (const wire of wires) expect(decodeTransaction(wire).instructions).toHaveLength(1);
    expect(decodeTransaction(wires[1]).transactionConfig?.priorityFeeLamports).toBe(42n);
  });
  it("pins instruction order and data through a fixed v0 review", async () => {
    const second = { ...ix, data: Uint8Array.of(9) };
    const request = bind({ ...v0, instructions: [ix, second] }, { kind: "fixed-layout" });
    const { rpc, wires } = bank();
    await prepareTransaction(rpc, request, options);
    expect(decodeTransaction(wires[1]).instructions.map((i) => i.data?.[0])).toEqual([7, 9]);
    expect(() => estimateTransactionSize({ ...request, instructions: [second, ix] })).toThrow(/changed/);
    second.data[0] = 4;
    expect(() => estimateTransactionSize(request)).toThrow(/changed/);
  });
  it.each([0, 1] as const)("keeps the reviewed v%i budget and counts its bid once", async (version) => {
    const input =
      version === 0
        ? { ...v0, instructions: [limit, ix, price] }
        : { ...v1, computeUnitLimit: 100000, loadedAccountsDataSizeLimit: 90000, priorityFeeLamports: 100n };
    const request = bind({ ...input, maxTransactionFeeLamports: 5100n }, { kind: "external-budget", requirePriorityFee: true });
    const { rpc, wires } = bank(50000n, [5100n, 5100n]);
    const estimate = await estimateTransactionResources(rpc, request, lifetime, options);
    expect(estimate.fees).toMatchObject({ transactionFeeLamports: 5100n, priorityFeeLamports: 100n, baseFeeLamports: 5000n });
    expect(estimate.resources.computeUnitLimit).toBe(100000);
    if (version === 1) expect(estimate.resources.loadedAccountsDataSizeLimit).toBe(90000);
    expect(wires[0]).toBe(wires[1]);
    expect(decodeTransaction(wires[0]).messageBytes).toEqual(compileTransaction(buildTransactionMessage(input, lifetime)).messageBytes);
    await expect(prepareTransaction(bank().rpc, request, { ...options, maxPriorityFeeLamports: 99n })).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
  });
  it("rejects missing, duplicate, malformed and out-of-range reviewed budgets", () => {
    for (const instructions of [
      [ix],
      [ix, price],
      [limit, limit, ix],
      [ix, budget(2, 0)],
      [ix, budget(2, 1400001)],
      [ix, { ...limit, data: Uint8Array.of(2) }],
      [ix, limit, budget(5, 1)],
    ])
      expect(() => bind({ ...v0, instructions }, { kind: "external-budget" })).toThrow(/conflicts/);
    expect(() => bind(v1, { kind: "external-budget" })).toThrow(/external-budget/);
  });
});
