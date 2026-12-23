import {
  AccountRole,
  address,
  blockhash,
  createSolanaRpcFromTransport,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type RpcTransport,
} from "@solana/kit";
import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { planTransactionRoute, estimateRoutePriorityFee, priorityFeeLamports, type TransactionRoute } from "../../src/compute.js";

const payer = address("So11111111111111111111111111111111111111112");
const programAddress = address("11111111111111111111111111111111");
const hot = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const cool = address("SysvarRent111111111111111111111111111111111");
const route = (id: string, key: Address, additionalCostLamports = 0n): TransactionRoute => ({
  id,
  additionalCostLamports,
  instructions: [{ programAddress, accounts: [{ address: key, role: AccountRole.WRITABLE }], data: new Uint8Array([42]) }],
});
const routes = () => [route("hot", hot), route("cool", cool)];
const options = { maxPriorityFeeLamports: 1000n };

function fixture() {
  const history = (bid: bigint) => Array.from({ length: 40 }, (_, i) => ({ slot: 100n - BigInt(i), prioritizationFee: i < 10 ? bid : 10_000n }));
  const samples = new Map<Address, ReturnType<typeof history>>([
    [hot, history(10_000n)],
    [cool, history(1000n)],
  ]);
  const getLatestBlockhash = vi.fn(() => ({
    send: async () => ({ context: { slot: 100n }, value: { blockhash: blockhash(programAddress), lastValidBlockHeight: 500n } }),
  }));
  const getRecentPrioritizationFees = vi.fn((keys: Address[]) => ({ send: async () => samples.get(keys[1]!)! }));
  const behavior = { slot: 100n, omit: false, finalError: false, inconsistent: false };
  const simulateTransaction = vi.fn((wire: string, config: { minContextSlot: bigint }) => ({
    send: async () => {
      const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if (msg.version !== 0) throw new Error("unexpected message");
      const target = msg.staticAccounts.includes(hot);
      const price = msg.instructions.find((ix) => ix.data?.[0] === 3)?.data;
      const bid = price ? Buffer.from(price).readBigUInt64LE(1) : 0n;
      const fee = 5000n + (55_000n * bid + 999_999n) / 1_000_000n;
      return {
        context: { slot: behavior.slot },
        value: {
          fee: behavior.omit ? null : fee + (bid && behavior.inconsistent ? 1n : 0n),
          unitsConsumed: 50_000n,
          err: behavior.finalError && target && bid > 0n ? "failed" : null,
        },
      };
    },
  }));
  const rpc = { getLatestBlockhash, getRecentPrioritizationFees, simulateTransaction } as unknown as Parameters<typeof planTransactionRoute>[0];
  return { rpc, getLatestBlockhash, getRecentPrioritizationFees, simulateTransaction, samples, behavior };
}

function cooling() {
  return Array.from({ length: 40 }, (_, i) => ({ slot: 100n - BigInt(i), prioritizationFee: i < 3 ? 500n : i < 10 ? 10001n : 1000n }));
}
it("bounds reductions by the full percentile, three recent minima and the caller floor", () => {
  const history = cooling();
  const bid = (bps: number, floor = 0n) => estimateRoutePriorityFee(history, 100n, { adaptivePriorityFeeBps: bps, minMicroLamportsPerCU: floor });
  expect(estimateRoutePriorityFee(history, 100n).congestion).toBeUndefined();
  expect(bid(0).microLamportsPerCU).toBe(10001n);
  expect(bid(2500)).toMatchObject({
    microLamportsPerCU: 7501n,
    congestion: {
      baselineMicroLamportsPerCU: 10001n,
      reductionMicroLamportsPerCU: 2500n,
      recentCeilingMicroLamportsPerCU: 500n,
      longWindowMicroLamportsPerCU: 1000n,
    },
  });
  expect(bid(10000).microLamportsPerCU).toBe(1000n);
  expect(bid(10000, 9000n).microLamportsPerCU).toBe(9000n);
  history[2]!.prioritizationFee = 7500n;
  expect(bid(10000).microLamportsPerCU).toBe(7500n);
  history[0]!.prioritizationFee = 11000n;
  expect(bid(10000).microLamportsPerCU).toBe(10001n);
  expect(bid(10000, 12500n).microLamportsPerCU).toBe(12500n);
  for (const n of [-1, 1.5, 10001, NaN, Infinity]) expect(() => bid(n)).toThrow(/adaptivePriorityFeeBps/);
});

it("ignores future slots and never treats a stale, sparse or gapped tail as cooling", () => {
  const samples = cooling();
  const options = { adaptivePriorityFeeBps: 5000 };
  const price = (s: typeof samples) => estimateRoutePriorityFee(s, 100n, options);
  const future = { slot: 101n, prioritizationFee: 99999n };
  expect(price([...samples, future, ...samples].reverse())).toEqual(price(samples));
  expect(() => price([...samples, { ...samples[0]!, prioritizationFee: 1n }])).toThrow(/Conflicting/);
  for (const rows of [samples.slice(2), samples.filter((s) => s.slot !== 99n), samples.slice(0, 29), samples.slice(0, 3).concat(samples.slice(10))]) {
    const q = price(rows);
    expect(q.congestion?.recentCeilingMicroLamportsPerCU).toBeNull();
    expect(q.microLamportsPerCU).toBe(q.market.microLamportsPerCU);
  }
  const high = (1n << 64n) - 1n;
  const huge = samples.map((s) => ({ ...s, prioritizationFee: s.prioritizationFee === 10001n ? high : 0n }));
  expect(price(huge).microLamportsPerCU).toBe(1n << 63n);
  expect(estimateRoutePriorityFee(samples, 100n, { ...options, recentSlots: 40 }).congestion?.reductionMicroLamportsPerCU).toBe(0n);
});

it("switches RPC routes after cooling without relaxing fee caps or reading shared locks twice", async () => {
  const f = fixture();
  f.samples.set(hot, cooling());
  f.samples.set(
    cool,
    cooling().map((s) => ({ ...s, prioritizationFee: 8000n })),
  );
  const order = [...routes(), route("other", hot)];
  const old = await planTransactionRoute(f.rpc, payer, order, options);
  expect(old.selected.id).toBe("cool");
  expect(old.selected).not.toHaveProperty("congestion");
  f.getRecentPrioritizationFees.mockClear();
  const result = await planTransactionRoute(f.rpc, payer, order, { ...options, adaptivePriorityFeeBps: 2500, maxPriorityFeeLamports: 413n });
  expect(f.getRecentPrioritizationFees).toHaveBeenCalledTimes(2);
  expect(result.selected).toMatchObject({ id: "hot", microLamportsPerCU: 7501n, priorityFeeLamports: 413n, market: { microLamportsPerCU: 10001n } });
  expect(result.plan.microLamportsPerCU).toBe(7501n);
  expect(result.rejected[0]!.id).toBe("cool");
  await expect(planTransactionRoute(f.rpc, payer, order, { ...options, adaptivePriorityFeeBps: 2500, maxPriorityFeeLamports: 412n })).rejects.toThrow(
    /eligible/,
  );
});

it("walks forward over real mainnet congestion windows without pricing from the next slot", () => {
  const fixture = JSON.parse(readFileSync(new URL("../fixtures/transactions/mainnet-congestion.json", import.meta.url), "utf8")) as {
    genesis: string;
    end: number;
    sets: number[][];
    locks: string[][];
    rows: [number, ...string[]][];
  };
  expect(fixture.genesis).toBe("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
  expect(fixture.locks).toHaveLength(6);
  expect(fixture.sets[0]).toEqual([]);
  expect(fixture.rows.at(-1)![0]).toBe(fixture.end);
  for (const [index, row] of fixture.rows.entries()) {
    expect(row).toHaveLength(fixture.sets.length + 1);
    if (index) expect(row[0]).toBe(fixture.rows[index - 1]![0] + 1);
  }
  for (const percentile of [50, 75, 90]) {
    let cases = 0,
      reduced = 0,
      additionalMisses = 0,
      baseline = 0n,
      savings = 0n;
    for (const [column, set] of fixture.sets.entries()) {
      if (!set.length) continue;
      const history = fixture.rows.map(([slot, ...fees]) => ({ slot: BigInt(slot), prioritizationFee: BigInt(fees[column]!) }));
      for (let i = 39; i + 1 < history.length; i++) {
        const observed = history.slice(i - 39, i + 1);
        const slot = history[i]!.slot;
        const prior = estimateRoutePriorityFee(observed, slot, { percentile }).microLamportsPerCU;
        const next = estimateRoutePriorityFee(observed, slot, { percentile, adaptivePriorityFeeBps: 2500 }).microLamportsPerCU;
        expect(next <= prior && 4n * next >= 3n * prior).toBe(true);
        cases++;
        if (next < prior) reduced++;
        const unseen = history[i + 1]!.prioritizationFee;
        if (unseen <= prior && unseen > next) additionalMisses++;
        const fee = priorityFeeLamports(100000, prior);
        baseline += fee;
        savings += fee - priorityFeeLamports(100000, next);
      }
    }
    expect(cases).toBe(1040);
    expect(savings).toBeGreaterThan(0n);
    if (percentile === 75)
      expect({ reduced, additionalMisses, baseline, savings }).toEqual({ reduced: 71, additionalMisses: 2, baseline: 894522n, savings: 71963n });
    console.log("Mainnet fee replay", { percentile, cases, reduced, additionalMisses, baseline, savings });
  }
});

it("uses one blockhash, prices writable sets once and ranks the total cost with stable ties", async () => {
  const f = fixture();
  const result = await planTransactionRoute(f.rpc, payer, [...routes(), route("other", cool)], options);
  expect(f.getLatestBlockhash).toHaveBeenCalledTimes(1);
  expect(f.getRecentPrioritizationFees.mock.calls).toEqual([[[payer, hot]], [[payer, cool]]]);
  expect(f.simulateTransaction.mock.calls).toHaveLength(6);
  expect(f.simulateTransaction.mock.calls.every(([, c]) => c.minContextSlot === 100n)).toBe(true);
  expect(result.quotes.map((q) => [q.id, q.totalCostLamports])).toEqual([
    ["cool", 5055n],
    ["other", 5055n],
    ["hot", 5550n],
  ]);
  expect(result.selected.windowSlots).toBe(10);
  expect(result.plan.instructions[0]!.accounts![0]!.address).toBe(cool);
  const adjusted = await planTransactionRoute(f.rpc, payer, [route("hot", hot), route("cool", cool, 600n)], options);
  expect(adjusted.selected.id).toBe("hot");
  expect(adjusted.quotes[1]!.totalCostLamports).toBe(5655n);
});

it("uses the full window for sparse recent observations and respects rising fees and floors", async () => {
  const { rpc, samples } = fixture();
  samples.set(
    cool,
    samples.get(cool)!.filter((_, i) => i === 0 || i >= 10),
  );
  const sparse = await planTransactionRoute(rpc, payer, [route("only", cool)], options);
  expect(sparse.selected).toMatchObject({ windowSlots: 40, microLamportsPerCU: 10_000n });
  samples.set(
    hot,
    samples.get(hot)!.map((s, i) => ({ ...s, prioritizationFee: i < 10 ? 12_000n : 0n })),
  );
  expect((await planTransactionRoute(rpc, payer, [route("only", hot)], options)).selected.microLamportsPerCU).toBe(12_000n);
  const result = await planTransactionRoute(rpc, payer, routes(), { ...options, minMicroLamportsPerCU: 11_000n });
  expect(result.selected.microLamportsPerCU).toBe(11_000n);
});

it("rejects unaffordable bids instead of letting a clipped price win", async () => {
  const { rpc } = fixture();
  const plan = await planTransactionRoute(rpc, payer, routes(), { maxPriorityFeeLamports: 55n });
  expect(plan.rejected).toEqual([{ id: "hot", reason: expect.stringMatching(/cap/) }]);
  expect(plan.selected.transactionFeeLamports).toBe(5055n);
  for (const limit of [{ maxPriorityFeeLamports: 54n }, { maxTransactionFeeLamports: 5054n }, { maxTotalCostLamports: 5054n }])
    await expect(planTransactionRoute(rpc, payer, routes(), { ...options, ...limit })).rejects.toThrow(/No eligible/);
  await expect(planTransactionRoute(rpc, payer, [route("extra", cool, 1n)], { ...options, maxTotalCostLamports: 5055n })).rejects.toThrow(/No eligible/);
});

it("filters simulation failures, stale samples and expired quotes", async () => {
  const { rpc, behavior, samples } = fixture();
  behavior.finalError = true;
  const result = await planTransactionRoute(rpc, payer, routes(), options);
  expect(result.selected.id).toBe("cool");
  expect(result.rejected[0]!.reason).toMatch(/Final simulation/);
  behavior.finalError = false;
  samples.set(hot, []);
  expect((await planTransactionRoute(rpc, payer, routes(), options)).rejected[0]!.reason).toMatch(/Insufficient/);
  behavior.slot = 102n;
  await expect(planTransactionRoute(rpc, payer, [{ ...route("expires", cool), expiresAtSlot: 101n }], options)).rejects.toThrow(/No eligible/);
  behavior.slot = 105n;
  await expect(planTransactionRoute(rpc, payer, routes(), options)).rejects.toThrow(/maxSlotDrift/);
  behavior.slot = 99n;
  await expect(planTransactionRoute(rpc, payer, routes(), options)).rejects.toThrow(/No eligible/);
});

it("requires an exact fee and rejects inconsistent quotes", async () => {
  const { rpc, behavior } = fixture();
  behavior.omit = true;
  await expect(planTransactionRoute(rpc, payer, routes(), options)).rejects.toThrow(/No eligible/);
  behavior.omit = false;
  behavior.inconsistent = true;
  await expect(planTransactionRoute(rpc, payer, routes(), options)).rejects.toThrow(/No eligible/);
});

it("isolates inputs across RPC calls and propagates cancellation", async () => {
  const { rpc } = fixture();
  const list = routes();
  const pending = planTransactionRoute(rpc, payer, list, options);
  list[1]!.additionalCostLamports = 50000n;
  list[1]!.id = "changed";
  expect((await pending).selected.id).toBe("cool");
  const controller = new AbortController();
  const aborted = planTransactionRoute(rpc, payer, routes(), { ...options, abortSignal: controller.signal });
  controller.abort();
  await expect(aborted).rejects.toThrow(/abort/i);
});

it("bounds fanout and rejects malformed quote policies before RPC", async () => {
  const { rpc, getLatestBlockhash } = fixture();
  for (const invalid of [[], [route("a", hot), route("a", cool)], [route("invalid", cool, -1n)], Array.from({ length: 9 }, (_, i) => route(String(i), hot))])
    await expect(planTransactionRoute(rpc, payer, invalid, options)).rejects.toThrow();
  await expect(planTransactionRoute(rpc, payer, routes(), { ...options, recentSlots: 2 })).rejects.toThrow(/recentSlots/);
  expect(getLatestBlockhash).not.toHaveBeenCalled();
});

it("quotes the exact final message through Kit on an RPC without simulation fees", async () => {
  let lastMessage = "";
  let now = 102;
  const transport = async ({ payload }: Parameters<RpcTransport>[0]) => {
    const { id, method, params } = payload as { id: string; method: string; params: unknown[] };
    const context = { slot: 100 };
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    if (method === "getLatestBlockhash") return reply({ context, value: { blockhash: programAddress, lastValidBlockHeight: 500 } });
    if (method === "getRecentPrioritizationFees") return reply(Array.from({ length: 10 }, (_, i) => ({ slot: 100 - i, prioritizationFee: 0 })));
    if (method === "simulateTransaction") {
      const tx = getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"));
      lastMessage = Buffer.from(tx.messageBytes).toString("base64");
      return reply({ context, value: { err: null, unitsConsumed: 50000 } });
    }
    if (method === "getFeeForMessage") {
      expect(params[0]).toBe(lastMessage);
      return reply({ context, value: 5000 });
    }
    if (method === "getSlot") return reply(now);
    throw new Error("Unexpected method " + method);
  };
  const rpc = createSolanaRpcFromTransport(transport as RpcTransport);
  const input = [{ ...route("only", cool), expiresAtSlot: 102n }];
  const result = await planTransactionRoute(rpc, payer, input, options);
  expect(result.selected).toMatchObject({ priorityFeeLamports: 0n, transactionFeeLamports: 5000n });
  expect(result.newestSlot).toBe(102n);
  now = 103;
  await expect(planTransactionRoute(rpc, payer, input, options)).rejects.toThrow(/No eligible/);
});

it("rejects unsafe instructions, stale lookup references and oversized routes without dropping steps", async () => {
  const { rpc, simulateTransaction } = fixture();
  const unsafe = [
    { programAddress: address("ComputeBudget111111111111111111111111111111"), data: new Uint8Array([2, 1, 0, 0, 0]) },
    { programAddress, data: new Uint8Array([4, 0, 0, 0]) },
    { programAddress, accounts: [{ address: cool, role: AccountRole.WRITABLE, lookupTableAddress: hot, addressIndex: 0 }] },
  ];
  for (const bad of unsafe)
    await expect(planTransactionRoute(rpc, payer, [{ ...route("bad", cool), instructions: [bad] }], options)).rejects.toThrow(/No eligible/);
  await expect(planTransactionRoute(rpc, payer, [{ ...route("over", cool), instructions: Array(64).fill({ programAddress }) }], options)).rejects.toThrow(
    /No eligible/,
  );
  expect(simulateTransaction).not.toHaveBeenCalled();
});
