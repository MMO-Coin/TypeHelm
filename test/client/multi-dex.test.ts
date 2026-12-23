import { AccountRole, getAddressDecoder } from "@solana/kit";
import { expect, it, vi } from "vitest";
import { bidBookQuote, constantProductQuote, planMultiDexSwap, type DexVenue, type SwapIntent } from "../../src/compute.js";
import { venueRoutes, impactOrder } from "../../src/multi-dex.js";
import { estimatePriceImpact, concentratedLiquidityQuote } from "../../src/compute.js";
import { readFileSync } from "node:fs";

const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const payer = key(1),
  source = key(2),
  destination = key(3),
  inputMint = key(4),
  outputMint = key(5);
const intent: SwapIntent = {
  owner: payer,
  source,
  destination,
  inputMint,
  outputMint,
  amountIn: 1000n,
  minimumAmountOut: 3001n,
  outputValue: { lamports: 1n, units: 1n },
};

function venue(n: number, opts: Partial<DexVenue> = {}): DexVenue {
  const programAddress = key(10 + n);
  return {
    id: "dex" + n,
    inputMint,
    outputMint,
    programAddress,
    expiresAtSlot: 100n,
    quote: (x) => 5n * x,
    build: (input, min) => ({
      programAddress,
      accounts: [source, destination].map((address) => ({ address, role: AccountRole.WRITABLE })),
      data: new Uint8Array([Number(input % 256n), Number(min % 256n)]),
    }),
    ...opts,
  };
}

it("rounds pool fees up before the swap and handles large integer reserves", () => {
  const quote = constantProductQuote(10000n, 100000n, 3000n);
  expect(quote(1n)).toBe(0n);
  expect(quote(100n)).toBe(980n);
  const large = 1n << 60n;
  expect(constantProductQuote(large, large, 0n)(large)).toBe(large / 2n);
  expect(() => constantProductQuote(0n, 1000n, 1n)).toThrow();
  expect(() => constantProductQuote(1n, 1n, 1000000n)).toThrow();
});

it("walks bids across levels and refuses partial lots and insufficient depth", () => {
  const levels = [
    { baseLots: 3n, quoteLotsPerBaseLot: 100n },
    { baseLots: 5n, quoteLotsPerBaseLot: 80n },
  ];
  const quote = bidBookQuote(levels, 10n, 4n, 10n);
  expect(quote(30n)).toBe(1196n);
  expect(quote(50n)).toBe(1836n);
  expect(quote(80n)).toBe(2796n);
  expect(quote(81n)).toBeNull();
  expect(quote(90n)).toBeNull();
  expect(() => bidBookQuote(levels.reverse(), 10n, 4n, 10n)).toThrow(/highest/);
  expect(quote(10n)).toBe(396n);
});

it("finds an off-grid liquidity boundary, aggregates costs, and preserves minimums and table order", () => {
  const a = venue(1, { quote: (x) => x * 6n, additionalCostLamports: 2n, lookupTables: [key(8)] });
  const b = venue(2, { quote: (x) => x * 9n, maxInput: 373n, expiresAtSlot: 97n, additionalCostLamports: 3n, lookupTables: [key(8), key(9)] });
  const { routes, allocations } = venueRoutes(payer, [a, b], intent);
  expect(routes).toHaveLength(2);
  const split = routes[1]!;
  expect(split).toMatchObject({ expiresAtSlot: 97n, additionalCostLamports: 5n, lookupTables: [key(8), key(9)] });
  const legs = allocations.get(split.id)!;
  expect(legs.map((l) => l.amountIn)).toEqual([627n, 373n]);
  expect(legs.reduce((sum, l) => sum + l.minimumAmountOut, 0n)).toBe(intent.minimumAmountOut);
  expect(legs.every((l) => l.minimumAmountOut > 0n && l.minimumAmountOut <= l.estimatedAmountOut)).toBe(true);
});

it("matches exhaustive integer search for mixed lot sizes and changing order book depth", () => {
  for (const n of [335n, 500n, 601n, 927n]) {
    const a = venue(1, { inputStep: 3n, quote: constantProductQuote(1234n, 13000n, 2700n) });
    const b = venue(2, {
      inputStep: 7n,
      quote: bidBookQuote(
        [
          { baseLots: 35n, quoteLotsPerBaseLot: 67n },
          { baseLots: 60n, quoteLotsPerBaseLot: 40n },
        ],
        7n,
        1n,
        5n,
      ),
    });
    let expected = 0n;
    for (let x = 3n; x < n; x += 3n) {
      const out = b.quote(n - x);
      if (!out) continue;
      const total = out + a.quote(x)!;
      if (total > expected) expected = total;
    }
    const result = venueRoutes(payer, [a, b], { ...intent, amountIn: n, minimumAmountOut: 2n });
    const split = [...result.allocations.values()].find((l) => l.length === 2)!;
    expect(split.reduce((sum, l) => sum + l.estimatedAmountOut, 0n)).toBe(expected);
  }
});

it("finds sparse common lot sizes and rejects impossible remainders", () => {
  const a = venue(1, { inputStep: 10007n });
  const b = venue(2, { inputStep: 10009n });
  const amountIn = 10007n * 3210n + 10009n * 4567n;
  const { allocations } = venueRoutes(payer, [a, b], { ...intent, amountIn });
  expect([...allocations.values()][0]!.map((l) => l.amountIn)).toEqual([10007n * 3210n, 10009n * 4567n]);
  expect(() => venueRoutes(payer, [venue(1, { inputStep: 6n }), venue(2, { inputStep: 10n })], { ...intent, amountIn: 1001n })).toThrow(/No viable/);
});

it("bounds local work and simulation fanout even for large trades", () => {
  const quote = vi.fn((n: bigint) => n * 5n);
  const venues = Array.from({ length: 6 }, (_, i) => venue(i, { quote, additionalCostLamports: BigInt(i) }));
  const { routes } = venueRoutes(payer, venues, { ...intent, amountIn: 1n << 53n });
  expect(routes).toHaveLength(8);
  expect(routes.filter((r) => r.instructions.length === 1)).toHaveLength(6);
  expect(routes[6]!.additionalCostLamports).toBe(1n);
  expect(quote.mock.calls.length).toBeLessThan(10000);
});

it("retains direct fallbacks when a split would broaden privileges or omit accounts", () => {
  const first = venue(0);
  const second = venue(1, { build: (n, min) => ({ ...first.build(n, min), programAddress: key(40) }) });
  const result = venueRoutes(payer, [first, second], intent);
  expect(result.routes).toHaveLength(1);
  expect(result.skipped.map((r) => r.reason)).toEqual(["Venue program mismatch", "Venue program mismatch"]);
  const conflicting = (n: number, role: AccountRole.READONLY | AccountRole.WRITABLE) => {
    const original = venue(n);
    return venue(n, {
      build: (x, y) => {
        const ix = original.build(x, y);
        return { ...ix, accounts: [...ix.accounts!, { address: key(99), role }] };
      },
    });
  };
  const mixed = venueRoutes(payer, [conflicting(1, AccountRole.READONLY), conflicting(2, AccountRole.WRITABLE)], intent);
  expect(mixed.routes).toHaveLength(2);
  expect(mixed.skipped[0]!.reason).toMatch(/privileges/);
  expect(() => venueRoutes(payer, [venue(0, { build: () => ({ programAddress: key(10) }) })], intent)).toThrow(/No viable/);
});

it("does not split dust, use a partial fill, or accept mismatched mint pairs", () => {
  const a = venue(1);
  expect(venueRoutes(payer, [a, venue(2)], { ...intent, minimumAmountOut: 1n }).routes).toHaveLength(2);
  expect(() => venueRoutes(payer, [a, a], intent)).toThrow(/Duplicate/);
  expect(() => venueRoutes(payer, [venue(2, { outputMint: key(22) })], intent)).toThrow(/mint pair/);
  expect(() => venueRoutes(payer, [venue(2, { quote: () => null })], intent)).toThrow(/No viable/);
  expect(() => venueRoutes(payer, [venue(2, { inputStep: 0n })], intent)).toThrow();
  expect(() => venueRoutes(payer, [venue(2, { quote: () => -1n })], intent)).toThrow();
});

it("keeps pairs by default and sizes a three-way split on three different lot grids", () => {
  const venues = [3n, 4n, 7n].map((inputStep, i) =>
    venue(i, { inputStep, additionalCostLamports: BigInt(i), validFromSlot: BigInt(20 + i), expiresAtSlot: BigInt(90 + i), quote: (x) => x * (200n - x) }),
  );
  for (const n of [36n, 51n, 67n, 88n, 99n]) {
    const order = { ...intent, amountIn: n, minimumAmountOut: 3n };
    expect(venueRoutes(payer, venues, order).routes.every((r) => r.instructions.length <= 2)).toBe(true);
    const result = venueRoutes(payer, venues, order, 3);
    const triple = result.routes.find((r) => r.instructions.length === 3)!;
    expect(triple).toMatchObject({ additionalCostLamports: 3n, validFromSlot: 22n, expiresAtSlot: 90n });
    const parts = result.allocations.get(triple.id)!;
    let best = 0n;
    for (let a = 3n; a < n; a += 3n)
      for (let b = 4n; a + b < n; b += 4n) {
        const c = n - a - b;
        if (c % 7n) continue;
        const out = 200n * n - a * a - b * b - c * c;
        if (out > best) best = out;
      }
    expect(parts.reduce((v, l) => v + l.estimatedAmountOut, 0n)).toBe(best);
    expect(parts.reduce((v, l) => v + l.amountIn, 0n)).toBe(n);
    expect(parts.map((l) => l.minimumAmountOut)).toEqual([1n, 1n, 1n]);
  }
});

it("combines shallow venues without weakening the aggregate floor", () => {
  const venues = [15n, 10n, 75n].map((maxInput, i) => venue(i, { maxInput, quote: (x) => (i === 0 ? 1n : x * 10n) }));
  const order = { ...intent, amountIn: 100n, minimumAmountOut: 813n };
  expect(() => venueRoutes(payer, venues, order)).toThrow(/No viable/);
  const result = venueRoutes(payer, venues, order, 3);
  const parts = [...result.allocations.values()][0]!;
  expect(parts.reduce((n, p) => n + p.minimumAmountOut, 0n)).toBe(813n);
  expect(parts.every((p) => p.minimumAmountOut > 0n && p.minimumAmountOut <= p.estimatedAmountOut)).toBe(true);
  expect(() => venueRoutes(payer, venues, { ...order, minimumAmountOut: 2n }, 3)).toThrow(/No viable/);
});

it("reserves simulation slots for both split sizes when six venues can fill the order", () => {
  const all = Array.from({ length: 6 }, (_, i) => venue(i, { quote: constantProductQuote(1000000n, 10000000n, 3000n) }));
  const { routes } = venueRoutes(payer, all, { ...intent, amountIn: 1000000n }, 3);
  expect(routes.map((r) => r.instructions.length).sort()).toEqual([1, 1, 1, 1, 1, 1, 2, 3]);
});

it("keeps the first eight candidates and adds splits that avoid each leading pool", () => {
  const all = Array.from({ length: 6 }, (_, i) => venue(i, { quote: constantProductQuote(1000000n, 10000000n, 3000n) }));
  const order = { ...intent, amountIn: 1000000n };
  const base = venueRoutes(payer, all, order, 3);
  const extended = venueRoutes(payer, all, order, 3, undefined, false, true);
  expect(extended.routes.slice(0, 8)).toEqual(base.routes);
  expect(extended.routes).toHaveLength(12);
  expect(extended.allocations.size).toBe(12);
  const best = extended.allocations.get(extended.routes[6]!.id)!;
  const extras = extended.routes.slice(8).map((r) => extended.allocations.get(r.id)!);
  expect(extras.some((split) => split.every((leg) => !best.some((l) => l.venue === leg.venue)))).toBe(true);
  for (const legs of extras) {
    expect(legs.reduce((n, l) => n + l.amountIn, 0n)).toBe(order.amountIn);
    expect(legs.reduce((n, l) => n + l.minimumAmountOut, 0n)).toBe(order.minimumAmountOut);
  }
});

it("replays both sides of finalized Raydium and Orca splits without combining different slots", () => {
  const sample = JSON.parse(readFileSync(new URL("../fixtures/transactions/mainnet-multi-dex.json", import.meta.url), "utf8")) as {
    genesis: string;
    wsol: string;
    usdc: string;
    rows: {
      slot: number;
      signature: string;
      forward: boolean;
      feeLamports: number;
      orca: {
        pool: string;
        input: string;
        output: string;
        liquidity: string;
        endTick: number;
        feeMillionths: number;
        sqrtPriceX64: string;
        postPriceX64: string;
      };
      raydium: { pool: string; input: string; output: string; reserveIn: string; reserveOut: string; feeMillionths: number }[];
    }[];
  };
  expect(sample.genesis).toBe("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
  expect(new Set(sample.rows.map((r) => r.signature)).size).toBe(sample.rows.length);
  expect(new Set(sample.rows.map((r) => r.forward)).size).toBe(2);
  const Q = 1n << 64n;
  for (const row of sample.rows) {
    const p = row.orca;
    const sqrt = BigInt(p.sqrtPriceX64),
      l = BigInt(p.liquidity),
      fee = BigInt(p.feeMillionths),
      input = BigInt(p.input);
    const net = (input * (1000000n - fee)) / 1000000n;
    const denominator = l * Q + net * sqrt;
    expect(row.forward ? (l * Q * sqrt + denominator - 1n) / denominator : sqrt + (net * Q) / l).toBe(BigInt(p.postPriceX64));
    const orca = concentratedLiquidityQuote({ aToB: row.forward, sqrtPriceX64: sqrt, liquidity: l, feeMillionths: fee, ticks: [], endTick: p.endTick });
    expect(orca(input)).toBe(BigInt(p.output));
    const total = input + row.raydium.reduce((n, c) => n + BigInt(c.input), 0n);
    const actual = BigInt(p.output) + row.raydium.reduce((n, c) => n + BigInt(c.output), 0n);
    const snapshot = { validFromSlot: BigInt(row.slot), expiresAtSlot: BigInt(row.slot) + 2n };
    const pools = [venue(1, { ...snapshot, id: p.pool, quote: orca })];
    let spot = row.forward ? (total * sqrt * sqrt) / (Q * Q) : (total * Q * Q) / (sqrt * sqrt);
    for (const [i, c] of row.raydium.entries()) {
      const x = BigInt(c.reserveIn),
        y = BigInt(c.reserveOut);
      const cp = constantProductQuote(x, y, BigInt(c.feeMillionths));
      expect(cp(BigInt(c.input))).toBe(BigInt(c.output));
      pools.push(venue(i + 2, { ...snapshot, id: c.pool, quote: cp }));
      const bench = (total * y) / x;
      if (bench > spot) spot = bench;
    }
    const order = impactOrder({ ...intent, amountIn: total, minimumAmountOut: 1n }, { spotAmountOut: spot, maxImpactBps: 100 });
    const best = (refine: boolean) =>
      Array.from(venueRoutes(payer, pools, order, 3, undefined, refine).allocations.values()).reduce((prev, legs) => {
        expect(legs.reduce((n, a) => n + a.amountIn, 0n)).toBe(total);
        expect(legs.reduce((n, a) => n + a.minimumAmountOut, 0n)).toBe(order.minimumAmountOut);
        const out = legs.reduce((n, a) => n + a.estimatedAmountOut, 0n);
        return out > prev ? out : prev;
      }, 0n);
    const baseline = best(false),
      optimized = best(true);
    expect(optimized).toBeGreaterThanOrEqual(baseline);
    expect(estimatePriceImpact(spot, optimized).impactBps).toBeLessThanOrEqual(100);
    console.log(
      "Multi-DEX receipt",
      JSON.stringify({
        slot: row.slot,
        forward: row.forward,
        input: String(total),
        gross: String(actual),
        spot: String(spot),
        baseline: String(baseline),
        optimized: String(optimized),
        feeLamports: row.feeLamports,
      }),
    );
  }
});
it("rounds the impact ceiling conservatively and never lowers a stricter minimum", () => {
  expect(estimatePriceImpact(10001n, 10000n)).toEqual({ spotAmountOut: 10001n, shortfall: 1n, impactBps: 1 });
  expect(estimatePriceImpact(100n, 110n).impactBps).toBe(0);
  expect(estimatePriceImpact((1n << 64n) - 1n, 0n).impactBps).toBe(10000);
  expect(impactOrder(intent, { spotAmountOut: 10001n, maxImpactBps: 1 }).minimumAmountOut).toBe(10000n);
  expect(impactOrder(intent, { spotAmountOut: 1000n, maxImpactBps: 0 }).minimumAmountOut).toBe(intent.minimumAmountOut);
  for (const maxImpactBps of [10000, -1, 0.5, NaN]) expect(() => impactOrder(intent, { spotAmountOut: 4n, maxImpactBps })).toThrow();
  for (const n of [0n, -1n, 1n << 64n]) expect(() => estimatePriceImpact(n, 1n)).toThrow();
});
it("refines a narrow pricing peak on a lot grid and preserves all candidate floors", () => {
  const quote = (x: bigint) => x * 3n + (x === 999987n ? 100n : 0n);
  const venues = [venue(1, { quote }), venue(2, { quote: (x) => 3n * x })];
  const order = { ...intent, amountIn: 1000000n, minimumAmountOut: 3000001n };
  expect(() => venueRoutes(payer, venues, order)).toThrow(/viable/);
  const result = venueRoutes(payer, venues, order, 2, undefined, true);
  const legs = Array.from(result.allocations.values())[0]!;
  expect(legs.map((l) => l.amountIn)).toEqual([999987n, 13n]);
  expect(legs.reduce((n, l) => n + l.minimumAmountOut, 0n)).toBe(order.minimumAmountOut);
});
it("rebalances three pools without violating their lot steps, caps or exact debit", () => {
  const pools = [17n, 5n, 3n].map((inputStep, i) =>
    venue(i + 1, { inputStep, maxInput: 650000n, quote: constantProductQuote(2000000n + BigInt(i) * 10000n, 9000000n, 100n) }),
  );
  const order = { ...intent, amountIn: 1500000n };
  const get = (refine: boolean) => Array.from(venueRoutes(payer, pools, order, 3, undefined, refine).allocations.values())[0]!;
  const before = get(false),
    after = get(true);
  expect(after).toHaveLength(3);
  for (const a of after) {
    const p = pools.find((p) => p.id === a.venue)!;
    expect(a.amountIn % p.inputStep!).toBe(0n);
    expect(a.amountIn).toBeLessThanOrEqual(p.maxInput!);
  }
  expect(after.reduce((n, a) => n + a.amountIn, 0n)).toBe(order.amountIn);
  expect(after.reduce((n, a) => n + a.estimatedAmountOut, 0n)).toBeGreaterThanOrEqual(before.reduce((n, a) => n + a.estimatedAmountOut, 0n));
});

it("stops a cancelled search before any venue calls", async () => {
  const quote = vi.fn(() => 9999n);
  const rpc = {} as Parameters<typeof planMultiDexSwap>[0];
  await expect(planMultiDexSwap(rpc, payer, [venue(1, { quote })], intent, { maxPriorityFeeLamports: 0n, abortSignal: AbortSignal.abort() })).rejects.toThrow(
    /abort/i,
  );
  expect(quote).not.toHaveBeenCalled();
});
