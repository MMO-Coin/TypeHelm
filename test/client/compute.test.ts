import {
  AccountRole,
  address,
  blockhash,
  createSolanaRpcFromTransport,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Instruction,
  type RpcTransport,
} from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { estimatePriorityFee, optimizeBatch, optimizeTransaction, planComputeBudget, priorityFeeLamports } from "../../src/compute.js";

const payer = address("So11111111111111111111111111111111111111112");
const programAddress = address("11111111111111111111111111111111");
const budget = address("ComputeBudget111111111111111111111111111111");
const app = { programAddress, data: new Uint8Array([42]) };
const limit = { programAddress: budget, data: new Uint8Array([2, 64, 13, 3, 0]) }; // 200,000
const price = { programAddress: budget, data: new Uint8Array([3, 16, 39, 0, 0, 0, 0, 0, 0]) }; // 10,000

function mock(...values: unknown[]) {
  const getLatestBlockhash = vi.fn(() => ({
    send: async () => ({ context: { slot: 100n }, value: { blockhash: blockhash(programAddress), lastValidBlockHeight: 500n } }),
  }));
  const simulateTransaction = vi.fn((wire: string, config: unknown) => ({
    send: async () => ({ value: values.shift() ?? { err: null, unitsConsumed: 50_000n } }),
  }));
  const rpc = { getLatestBlockhash, simulateTransaction } as unknown as Parameters<typeof optimizeTransaction>[0];
  function decode(index: number) {
    const [wire, config] = simulateTransaction.mock.calls[index]!;
    expect(config).toMatchObject({ encoding: "base64", sigVerify: false });
    const bytes = getBase64Encoder().encode(wire);
    const tx = getTransactionDecoder().decode(bytes);
    expect(tx.signatures[payer]).toBeNull();
    const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (message.version !== 0) throw new Error("Expected a v0 transaction");
    return { size: bytes.length, data: message.instructions.map((i) => Array.from(i.data ?? [])) };
  }
  return { rpc, simulateTransaction, getLatestBlockhash, decode };
}

describe("atomic transaction batches", () => {
  const owner = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  const withRole = (role: AccountRole) => ({ ...app, accounts: [{ address: owner, role }] });

  it("keeps group boundaries and signer slots under a single fee cap", async () => {
    const { rpc, simulateTransaction, decode } = mock();
    const signed = withRole(AccountRole.READONLY_SIGNER);
    const groups = [[signed, { ...app, data: new Uint8Array([33]) }], [signed], [app]];
    const plan = await optimizeBatch(rpc, payer, groups, { microLamportsPerCU: 100_000n, maxPriorityFeeLamports: 2n });
    expect(plan).toMatchObject({ groupOffsets: [0, 2, 3], separateSignatureCount: 5, signatureCount: 2, priorityFeeLamports: 2n });
    expect(decode(1).data.slice(0, 4)).toEqual([[42], [33], [42], [42]]);
    expect(plan.instructions).toHaveLength(6);
    expect(simulateTransaction).toHaveBeenCalledTimes(2);
    expect(groups.map((g) => g.length)).toEqual([2, 1, 1]);
  });

  it("rejects cross-group privilege changes in either direction", async () => {
    const { rpc, getLatestBlockhash } = mock();
    for (const role of [AccountRole.WRITABLE, AccountRole.READONLY_SIGNER, AccountRole.WRITABLE_SIGNER]) {
      const groups = [[withRole(AccountRole.READONLY)], [withRole(role)]];
      await expect(optimizeBatch(rpc, payer, groups)).rejects.toThrow(/privileges/);
      await expect(optimizeBatch(rpc, payer, groups.reverse())).rejects.toThrow(/privileges/);
    }
    expect(getLatestBlockhash).not.toHaveBeenCalled();
  });

  it("rejects ambiguous budgets, nonce, indexed and empty groups before any RPC", async () => {
    const { rpc, getLatestBlockhash } = mock();
    const unsafe: Instruction[] = [
      limit,
      price,
      { ...app, data: new Uint8Array([4, 0, 0, 0]) },
      { programAddress: address("Ed25519SigVerify111111111111111111111111111") },
      { ...app, accounts: [{ address: address("Sysvar1nstructions1111111111111111111111111"), role: AccountRole.READONLY }] },
    ];
    for (const ix of unsafe) await expect(optimizeBatch(rpc, payer, [[app], [app, ix]])).rejects.toThrow();
    await expect(optimizeBatch(rpc, payer, [[app]])).rejects.toThrow(/two/);
    await expect(optimizeBatch(rpc, payer, [[app], []])).rejects.toThrow(/Empty/);
    expect(getLatestBlockhash).not.toHaveBeenCalled();
  });

  it("never retries partial batches after a failed simulation or size overflow", async () => {
    const { rpc, simulateTransaction } = mock({ err: "InstructionError" });
    const large = { ...app, data: new Uint8Array(600) };
    await expect(optimizeBatch(rpc, payer, [[large], [large]])).rejects.toThrow(/size|bytes/i);
    expect(simulateTransaction).not.toHaveBeenCalled();
    await expect(optimizeBatch(rpc, payer, [[app], [app]])).rejects.toThrow(/Probe simulation/);
    expect(simulateTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("dynamic priority fees", () => {
  const samples = [0n, 50_000n, 1_000n, 0n, 5_000n].map((prioritizationFee, i) => ({ slot: 100n - BigInt(i), prioritizationFee }));
  const options = { dynamicPriorityFee: {}, maxPriorityFeeLamports: 500n };
  function market(...values: unknown[]) {
    const m = mock(...values);
    const send = vi.fn(async () => samples);
    const query = vi.fn(() => ({ send }));
    Object.assign(m.rpc, { getRecentPrioritizationFees: query });
    return { ...m, query, send };
  }

  it("keeps zero slots, ignores future and expired data, and counts each slot once", () => {
    const input = [...samples, samples[1]!, { slot: 101n, prioritizationFee: 6n }, { slot: 60n, prioritizationFee: 6n }];
    expect(estimatePriorityFee(input, 100n)).toEqual({ percentile: 50, microLamportsPerCU: 1000n, newestSlot: 100n, contextSlot: 100n, sampleCount: 5 });
    expect(estimatePriorityFee(input, 100n, { percentile: 40 }).microLamportsPerCU).toBe(0n);
    expect(estimatePriorityFee(input, 100n, { percentile: 75 }).microLamportsPerCU).toBe(5000n);
    expect(estimatePriorityFee(input, 100n, { percentile: 100 }).microLamportsPerCU).toBe(50_000n);
  });

  it("rejects insufficient, stale, conflicting or malformed observations", () => {
    expect(() => estimatePriorityFee([], 100n)).toThrow(/Insufficient/);
    expect(() => estimatePriorityFee(samples, 111n)).toThrow(/Stale/);
    expect(() => estimatePriorityFee([...samples, { slot: 100n, prioritizationFee: 1n }], 100n)).toThrow(/Conflicting/);
    for (const bad of [
      { slot: -1n, prioritizationFee: 1n },
      { slot: 98n, prioritizationFee: 1n << 64n },
    ])
      expect(() => estimatePriorityFee([bad], 100n)).toThrow(RangeError);
    for (const policy of [{ percentile: 0 }, { percentile: 100.1 }, { lookbackSlots: 151 }, { minSamples: 0 }, { minSamples: 6, lookbackSlots: 5 }])
      expect(() => estimatePriorityFee(samples, 100n, policy)).toThrow(RangeError);
  });

  it("queries only the payer and distinct writable keys and sends the selected price to simulation", async () => {
    const { rpc, query, send, decode } = market();
    const vault = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    const ix = {
      ...app,
      accounts: [
        { address: budget, role: AccountRole.READONLY },
        { address: vault, role: AccountRole.READONLY },
        { address: payer, role: AccountRole.WRITABLE_SIGNER },
        { address: vault, role: AccountRole.WRITABLE },
      ],
    };
    const abortSignal = new AbortController().signal;
    const quote = await optimizeTransaction(rpc, payer, [price, ix, limit, ix], { ...options, abortSignal });
    expect(query).toHaveBeenCalledExactlyOnceWith([payer, vault]);
    expect(send).toHaveBeenCalledWith({ abortSignal });
    expect(quote).toMatchObject({
      originalPriorityFeeLamports: 2000n,
      microLamportsPerCU: 1000n,
      priorityFeeLamports: 55n,
      market: { capped: false, sampleCount: 5 },
    });
    expect(decode(1).data[0]).toEqual([3, 232, 3, 0, 0, 0, 0, 0, 0]);
  });

  it("fits the bid into both caps after accounting for multiple signatures", async () => {
    const probe = { err: null, unitsConsumed: 50_000n, fee: 10_000n };
    const policy = { ...options, maxTransactionFeeLamports: 10_010n };
    const plan = await optimizeTransaction(market(probe, { ...probe, fee: 10_010n }).rpc, payer, [app], policy);
    expect(plan).toMatchObject({ microLamportsPerCU: 181n, priorityFeeLamports: 10n, market: { microLamportsPerCU: 1000n, capped: true } });
    await expect(optimizeTransaction(market(probe, { ...probe, fee: 10_011n }).rpc, payer, [app], policy)).rejects.toThrow(/Simulated fee/);
    await expect(optimizeTransaction(market(probe).rpc, payer, [app], { ...policy, maxTransactionFeeLamports: 9999n })).rejects.toThrow(/Base fee/);
    await expect(optimizeTransaction(market().rpc, payer, [app], policy)).rejects.toThrow(/did not provide/);
    const free = await optimizeTransaction(market().rpc, payer, [app, price], { ...options, maxPriorityFeeLamports: 0n });
    expect(free.priorityFeeLamports).toBe(0n);
  });

  it("refreshes the market for each Kit request and caps a sudden spike", async () => {
    let bid = 0;
    const calls: string[] = [];
    const transport = async ({ payload }: Parameters<RpcTransport>[0]) => {
      const { id, method, params } = payload as { id: string; method: string; params: unknown[] };
      calls.push(method);
      const context = { slot: 100 };
      const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
      if (method === "getLatestBlockhash") return reply({ context, value: { blockhash: programAddress, lastValidBlockHeight: 500 } });
      if (method === "getRecentPrioritizationFees") {
        expect(params).toEqual([[payer]]);
        return reply(samples.map((s) => ({ slot: Number(s.slot), prioritizationFee: bid })));
      }
      if (method === "simulateTransaction") return reply({ context, value: { err: null, unitsConsumed: 50_000 } });
      throw new Error("Unexpected RPC call " + method);
    };
    const rpc = createSolanaRpcFromTransport(transport as RpcTransport);
    const quiet = await optimizeTransaction(rpc, payer, [app], options);
    expect(quiet.priorityFeeLamports).toBe(0n);
    expect(quiet.instructions).toHaveLength(2);
    bid = 1_000_000;
    const busy = await optimizeTransaction(rpc, payer, [app], options);
    expect(busy).toMatchObject({ microLamportsPerCU: 9090n, priorityFeeLamports: 500n, market: { capped: true, microLamportsPerCU: 1_000_000n } });
    expect(calls.filter((name) => name === "getRecentPrioritizationFees")).toHaveLength(2);
    expect(calls.filter((name) => name === "simulateTransaction")).toHaveLength(4);
  });

  it("honors cancellation even if the fee provider ignores the signal", async () => {
    const controller = new AbortController();
    const { rpc, send, simulateTransaction } = market();
    send.mockImplementationOnce(async () => {
      controller.abort();
      return samples;
    });
    await expect(optimizeTransaction(rpc, payer, [app], { ...options, abortSignal: controller.signal })).rejects.toThrow(/abort/i);
    expect(simulateTransaction).not.toHaveBeenCalled();
  });

  it("never opts in by default or falls back to an unbounded bid", async () => {
    const { rpc, query, simulateTransaction, getLatestBlockhash, send } = market();
    await expect(optimizeTransaction(rpc, payer, [app], { dynamicPriorityFee: {} })).rejects.toThrow(/requires/);
    await expect(optimizeTransaction(rpc, payer, [app], { ...options, microLamportsPerCU: 10n })).rejects.toThrow(/either/);
    await expect(optimizeTransaction(rpc, payer, [app], { ...options, dynamicPriorityFee: false as never })).rejects.toThrow(/object/);
    await expect(optimizeTransaction(mock().rpc, payer, [app], options)).rejects.toThrow(/support/);
    expect(getLatestBlockhash).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    send.mockRejectedValueOnce(new Error("Fee data unavailable"));
    await expect(optimizeTransaction(rpc, payer, [app], options)).rejects.toThrow(/unavailable/);
    expect(simulateTransaction).not.toHaveBeenCalled();
    const fixed = await optimizeTransaction(rpc, payer, [app, price]);
    expect(fixed.market).toBeUndefined();
    expect(fixed.microLamportsPerCU).toBe(10_000n);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe("compute budgets", () => {
  it("uses a 10% margin, rounds up and flags clipped headroom", () => {
    expect(planComputeBudget(50_000)).toMatchObject({ unitLimit: 55_000, marginClamped: false, priorityFeeLamports: 0n });
    expect(planComputeBudget(1).unitLimit).toBe(2);
    expect(planComputeBudget(1_400_000)).toMatchObject({ unitLimit: 1_400_000, marginClamped: true });
    expect(planComputeBudget(100, { marginBps: 0 }).unitLimit).toBe(100);
    expect(() => planComputeBudget(51, { maxUnits: 50 })).toThrow(/maxUnits/);
  });

  it("keeps exact bigint amounts and bounds the rounded priority fee", () => {
    expect(priorityFeeLamports(1, 1n)).toBe(1n);
    expect(priorityFeeLamports(1_000_000, (1n << 64n) - 1n)).toBe((1n << 64n) - 1n);
    expect(() => priorityFeeLamports(1_400_000, (1n << 64n) - 1n)).toThrow();
    for (const units of [1, 3, 100, 99_999, 1_399_999]) {
      for (const cap of [0n, 1n, 123n, 999_999n]) {
        const plan = planComputeBudget(units, { microLamportsPerCU: 1n << 55n, maxPriorityFeeLamports: cap });
        expect(plan.priorityFeeLamports).toBeLessThanOrEqual(cap);
        expect(priorityFeeLamports(plan.unitLimit, plan.microLamportsPerCU + 1n)).toBeGreaterThan(cap);
      }
    }
  });

  it.each([0, -1, NaN, Infinity, 1.1, 1_400_001])("rejects invalid units %s", (units) => {
    expect(() => planComputeBudget(units)).toThrow(RangeError);
    expect(() => priorityFeeLamports(units, 0n)).toThrow(RangeError);
  });
});

describe("v0 transaction optimizer", () => {
  it("verifies an unsigned plan without adding a paid bid or touching the input", async () => {
    const { rpc, decode, simulateTransaction, getLatestBlockhash } = mock();
    const data = new Uint8Array([42]);
    const pending = optimizeTransaction(rpc, payer, [{ programAddress, data }]);
    data[0] = 43;
    const plan = await pending;
    expect(getLatestBlockhash).toHaveBeenCalledTimes(1);
    expect(simulateTransaction).toHaveBeenCalledTimes(2);
    expect(decode(0).data).toEqual([[42], [2, 192, 92, 21, 0]]);
    expect(decode(1)).toEqual({ size: plan.wireBytes, data: [[42], [2, 216, 214, 0, 0]] });
    expect(plan).toMatchObject({ originalPriorityFeeLamports: null, transactionFeeLamports: null, priorityFeeLamports: 0n });
    expect(plan.instructions).toHaveLength(2);
  });

  it("retains application, heap and budget slots and quotes the final RPC fee separately", async () => {
    const heap = { programAddress: budget, data: new Uint8Array([1, 0, 128, 0, 0]) };
    const input = [price, app, heap, limit];
    const { rpc, decode } = mock({ err: null, unitsConsumed: 50_000n }, { err: null, unitsConsumed: 50_000n, fee: 5550n });
    const plan = await optimizeTransaction(rpc, payer, input, { maxTransactionFeeLamports: 5550n });
    expect(plan).toMatchObject({ unitLimit: 55_000, originalPriorityFeeLamports: 2000n, priorityFeeLamports: 550n, transactionFeeLamports: 5550n });
    expect(decode(0).data).toEqual([[3, 0, 0, 0, 0, 0, 0, 0, 0], [42], [...heap.data], [...limit.data]]);
    expect(decode(1).data).toEqual([[...price.data], [42], [...heap.data], [2, 216, 214, 0, 0]]);
    expect(input[3]!.data).toEqual(new Uint8Array([2, 64, 13, 3, 0]));
  });

  it("applies both ceilings even when the caller overrides an existing bid", async () => {
    const { rpc, decode } = mock();
    const plan = await optimizeTransaction(rpc, payer, [app, price], { maxUnits: 51_000, microLamportsPerCU: 80_000n, maxPriorityFeeLamports: 1n });
    expect(plan).toMatchObject({ unitLimit: 51_000, marginClamped: true, microLamportsPerCU: 19n, priorityFeeLamports: 1n });
    expect(decode(1).data[1]).toEqual([3, 19, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("validates the policy and instruction list before RPC access", async () => {
    const { rpc, getLatestBlockhash } = mock();
    for (const options of [
      { maxUnits: 0 },
      { marginBps: -1 },
      { marginBps: 10001 },
      { microLamportsPerCU: 1n << 64n },
      { microLamportsPerCU: 1 as unknown as bigint },
      { maxPriorityFeeLamports: -1n },
      { maxTransactionFeeLamports: -1n },
    ])
      await expect(optimizeTransaction(rpc, payer, [app], options)).rejects.toThrow(RangeError);
    const malformed: Instruction[][] = [
      [],
      [limit],
      [app, price, price],
      [app, limit, limit],
      [app, { programAddress: budget }],
      [app, { ...limit, data: new Uint8Array([2]) }],
      [app, { ...price, accounts: [{ address: payer, role: AccountRole.WRITABLE }] }],
    ];
    for (const list of malformed) await expect(optimizeTransaction(rpc, payer, list)).rejects.toThrow();
    await expect(optimizeTransaction(rpc, payer, [app], { abortSignal: AbortSignal.abort() })).rejects.toThrow();
    expect(getLatestBlockhash).not.toHaveBeenCalled();
  });

  it("rejects a transaction that no longer fits after adding the limit", async () => {
    const { rpc, simulateTransaction } = mock();
    await expect(optimizeTransaction(rpc, payer, [{ programAddress, data: new Uint8Array(1040) }])).rejects.toThrow(/size|bytes/i);
    expect(simulateTransaction).not.toHaveBeenCalled();
  });

  it("refuses failed or inconsistent simulations and missing fee data under a cap", async () => {
    const ok = { err: null, unitsConsumed: 100n };
    const bad = { err: "BlockhashNotFound" };
    const run = (...responses: unknown[]) => optimizeTransaction(mock(...responses).rpc, payer, [app]);
    await expect(run(bad)).rejects.toMatchObject({ cause: bad.err });
    await expect(run(ok, bad)).rejects.toThrow(/Final simulation/);
    await expect(run(ok, { ...ok, unitsConsumed: 101n })).rejects.toThrow(/increased/);
    for (const unitsConsumed of [undefined, 0n, -1n, 5, 1_400_001n]) await expect(run({ err: null, unitsConsumed })).rejects.toThrow(/unitsConsumed/);
    await expect(optimizeTransaction(mock().rpc, payer, [app], { maxTransactionFeeLamports: 6000n })).rejects.toThrow(/did not provide/);
    await expect(optimizeTransaction(mock(ok, { ...ok, fee: 6001n }).rpc, payer, [app], { maxTransactionFeeLamports: 6000n })).rejects.toThrow(/exceeded/);
  });
});
