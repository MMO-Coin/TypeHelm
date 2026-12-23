import { isWritableRole, type Address, type Instruction } from "@solana/kit";
import type { TransactionRoute } from "./compute.js";
import { quoteDeadline, type PriceBounds } from "./swap-protection.js";
import { batchLayout, copyInstructions } from "./batch-layout.js";
import { prepareSwap, type SwapIntent } from "./swap-routing.js";

const MAX = (1n << 64n) - 1n;
function amount(n: bigint, name: string, min = 1n, max = MAX) {
  if (typeof n !== "bigint" || n < min || n > max) throw new RangeError("Invalid " + name);
  return n;
}

/** A trusted venue adapter for a single side of a pool or order book. Quotes use an immutable local snapshot. */
export interface DexVenue {
  id: string;
  programAddress: Address;
  inputMint: Address;
  outputMint: Address;
  expiresAtSlot: bigint;
  validFromSlot?: bigint;
  lookupTables?: readonly Address[];
  /** Maximum executable size and lot increment in raw input units. */
  maxInput?: bigint;
  inputStep?: bigint;
  /** Per-use costs outside token proceeds and network fees. */
  additionalCostLamports?: bigint;
  /** Return the expected net credit or null for an unavailable fill. No RPC calls. */
  quote: (amountIn: bigint) => bigint | null;
  /** Build a single exact-input instruction that enforces the minimum output on chain. */
  build: (amountIn: bigint, minimumAmountOut: bigint) => Instruction;
}

export interface SwapAllocation {
  venue: string;
  amountIn: bigint;
  minimumAmountOut: bigint;
  estimatedAmountOut: bigint;
}

export interface PriceImpactPolicy {
  /** Fee-free output at the reference spot price for this exact order, in output base units. */
  spotAmountOut: bigint;
  /** Maximum shortfall including pool fees and token rounding, before network costs. */
  maxImpactBps: number;
}

export function estimatePriceImpact(spotAmountOut: bigint, amountOut: bigint) {
  amount(spotAmountOut, "spot output");
  amount(amountOut, "execution output", 0n);
  const shortfall = spotAmountOut > amountOut ? spotAmountOut - amountOut : 0n;
  return { spotAmountOut, shortfall, impactBps: Number((shortfall * 10000n + spotAmountOut - 1n) / spotAmountOut) };
}

export function impactOrder(intent: SwapIntent, policy?: PriceImpactPolicy) {
  if (policy === undefined) return intent;
  const spot = amount(policy?.spotAmountOut, "spot output");
  const cap = policy.maxImpactBps;
  if (!Number.isSafeInteger(cap) || cap < 0 || cap >= 10000) throw new RangeError("Invalid maxImpactBps");
  const floor = spot - (spot * BigInt(cap)) / 10000n;
  const minimum = amount(intent.minimumAmountOut, "minimum output");
  return { ...intent, minimumAmountOut: minimum > floor ? minimum : floor };
}

/** Constant-product pool with one input fee rounded up. Use tradable reserves after accrued fees. */
export function constantProductQuote(reserveIn: bigint, reserveOut: bigint, feeMillionths: bigint) {
  amount(reserveIn, "input reserve");
  amount(reserveOut, "output reserve");
  amount(feeMillionths, "pool fee", 0n, 999999n);
  return (input: bigint) => {
    amount(input, "input");
    const net = input - (input * feeMillionths + 999999n) / 1000000n;
    return (net * reserveOut) / (reserveIn + net);
  };
}

/** Sell whole base lots against bids. Each price is the number of quote lots per base lot. */
export function bidBookQuote(
  levels: readonly { baseLots: bigint; quoteLotsPerBaseLot: bigint }[],
  baseLotSize: bigint,
  quoteLotSize: bigint,
  takerFeeBps: bigint,
) {
  amount(baseLotSize, "base lot size");
  amount(quoteLotSize, "quote lot size");
  amount(takerFeeBps, "taker fee", 0n, 9999n);
  let depth = 0n,
    proceeds = 0n;
  const book = levels.map((l) => {
    const price = amount(l.quoteLotsPerBaseLot, "bid");
    const size = amount(l.baseLots, "depth");
    depth += size;
    proceeds += price * size;
    return { depth, proceeds, price };
  });
  if (book.some((l, i) => i > 0 && l.price > book[i - 1]!.price)) throw new Error("Order bids from highest to lowest");
  return (input: bigint) => {
    amount(input, "input");
    if (input % baseLotSize) return null;
    const lots = input / baseLotSize;
    if (lots > depth) return null;
    let low = 0,
      high = book.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (book[mid]!.depth >= lots) high = mid;
      else low = mid + 1;
    }
    const level = book[low]!;
    const gross = level.proceeds - (level.depth - lots) * level.price;
    return (gross - (gross * takerFeeBps + 9999n) / 10000n) * quoteLotSize;
  };
}

interface Leg {
  venue: DexVenue;
  input: bigint;
  output: bigint;
}
interface Candidate {
  legs: Leg[];
  estimated: bigint;
  cost: bigint;
  score: bigint;
}

function market(v: DexVenue, intent: SwapIntent) {
  if (!v.id?.trim()) throw new Error("Expected nonempty venue ID");
  if (v.inputMint !== intent.inputMint || v.outputMint !== intent.outputMint) throw new Error("Venue mint pair mismatch");
  const step = amount(v.inputStep ?? 1n, "input step");
  const cap = amount(v.maxInput ?? MAX, "maximum input");
  amount(v.expiresAtSlot, "expiry slot", 0n);
  if (v.validFromSlot !== undefined) amount(v.validFromSlot, "snapshot slot", 0n, v.expiresAtSlot);
  const cost = amount(v.additionalCostLamports ?? 0n, "venue cost", 0n);
  const cache = new Map<bigint, bigint | null>();
  function leg(input: bigint): Leg | undefined {
    if (input <= 0n || input > cap || input % step) return;
    if (!cache.has(input)) {
      const out = v.quote(input);
      cache.set(input, out === null ? null : amount(out, "venue quote", 0n));
    }
    const output = cache.get(input);
    if (output) return { venue: v, input, output };
  }
  return { leg, step, cap, cost };
}

type Market = ReturnType<typeof market>;

// Solve a * lots + b * otherLots = total. Every valid left input is
// offset + k * stride, even when the two lot sizes are relatively prime.
function sharedGrid(a: bigint, b: bigint, total: bigint) {
  let x = a,
    y = b,
    u = 1n,
    v = 0n;
  while (y) {
    const q = x / y;
    [x, y] = [y, x % y];
    [u, v] = [v, u - q * v];
  }
  if (total % x) return;
  const stride = a * (b / x);
  const offset = (((a * u * (total / x)) % stride) + stride) % stride;
  return { offset, stride };
}

function bestPair(a: Market, b: Market, total: bigint, nested = false, refine = false) {
  const lo = total > b.cap ? total - b.cap : 1n;
  const hi = total > a.cap ? a.cap : total - 1n;
  if (hi < lo) return;
  const grid = sharedGrid(a.step, b.step, total);
  if (!grid) return;
  const { stride, offset } = grid;
  const start = lo + ((((offset - lo) % stride) + stride) % stride);
  if (start > hi) return;
  const last = (hi - start) / stride;
  let winner: { legs: Leg[]; output: bigint; index: bigint } | undefined;
  function evaluate(index: bigint) {
    const x = start + index * stride;
    const left = a.leg(x),
      right = b.leg(total - x);
    if (!left || !right) return;
    const output = left.output + right.output;
    if (output <= MAX && (!winner || output > winner.output)) winner = { legs: [left, right], output, index };
  }
  if (last < (nested ? 64n : 2048n)) {
    for (let i = 0n; i <= last; i++) evaluate(i);
    return winner;
  }
  // Include common fixed splits before refining a bounded sample of the grid.
  for (const pct of [10n, 20n, 25n, 50n, 75n, 80n, 90n]) {
    const x = (total * pct) / 100n;
    if (x >= start && x <= hi) evaluate((x - start) / stride);
  }
  let low = 0n,
    high = last;
  for (let round = 0; round < (nested ? 4 : 6); round++) {
    const slices = nested ? (round === 0 ? 16n : 6n) : round === 0 ? 64n : 16n;
    const width = high - low;
    for (let i = 0n; i <= slices; i++) {
      evaluate(low + (i * width) / slices);
    }
    if (!winner || width <= slices) break;
    const radius = (width + slices - 1n) / slices;
    const center = winner.index;
    low = center > radius ? center - radius : 0n;
    high = center + radius < last ? center + radius : last;
  }
  if (refine && !nested) {
    // Token fees and lot rounding create small local peaks. Keep the original
    // winner and inspect distinct neighborhoods, including both depth edges.
    const centers = [0n, last];
    if (winner) centers.push(winner.index);
    for (let i = 1n; i < 256n; i++) evaluate((i * last) / 256n);
    if (winner) centers.push(winner.index);
    for (const center of new Set(centers)) {
      for (let d = 1n; d <= 48n; d++) {
        if (center >= d) evaluate(center - d);
        if (center + d <= last) evaluate(center + d);
      }
    }
  }
  return winner;
}

// Put the coarsest market on the outer grid. The remainder must be
// divisible by the common divisor of the other two market lot sizes.
function bestTriple(markets: Market[], total: bigint, improve = false) {
  const [a, b, c] = markets.sort((x, y) => (x.step > y.step ? -1 : x.step < y.step ? 1 : 0)) as [Market, Market, Market];
  let x = b.step,
    y = c.step;
  while (y) [x, y] = [y, x % y];
  const grid = sharedGrid(a.step, x, total);
  if (!grid) return;
  const { offset, stride } = grid;
  const available = b.cap - (b.cap % b.step) + c.cap - (c.cap % c.step);
  const lo = total > available ? total - available : 1n;
  const hi = total - b.step - c.step < a.cap ? total - b.step - c.step : a.cap;
  const first = lo + ((((offset - lo) % stride) + stride) % stride);
  if (first > hi) return;
  const last = (hi - first) / stride;
  let winner: { legs: Leg[]; output: bigint; index: bigint } | undefined;
  const visited = new Set<bigint>();
  function evaluate(index: bigint, refine = false) {
    if (!refine && visited.has(index)) return;
    visited.add(index);
    const head = a.leg(first + index * stride);
    if (!head) return;
    const pair = bestPair(b, c, total - head.input, !refine);
    if (!pair) return;
    const output = head.output + pair.output;
    if (output <= MAX && (!winner || output > winner.output)) winner = { legs: [head, ...pair.legs], output, index };
  }
  let lower = 0n,
    upper = last;
  for (let round = 0; round < 5; round++) {
    const width = upper - lower;
    const slices = last < 64n ? 64n : round === 0 ? 16n : 6n;
    for (let i = 0n; i <= slices; i++) evaluate(lower + (i * width) / slices);
    if (!winner || width <= slices) break;
    const radius = (width + slices - 1n) / slices;
    lower = winner.index > radius ? winner.index - radius : 0n;
    upper = winner.index + radius < last ? winner.index + radius : last;
  }
  if (winner) evaluate(winner.index, true);
  if (winner && improve) {
    // Rebalance two legs at a time while keeping the third fill intact.
    // Accept strict improvements only. Each pair stays on its own lot grid.
    for (let pass = 0; pass < 2; pass++) {
      const before = winner.output;
      for (const [i, j] of [
        [0, 1],
        [0, 2],
        [1, 2],
      ] as const) {
        const left = winner.legs[i]!,
          right = winner.legs[j]!;
        const pair = bestPair(markets[i]!, markets[j]!, left.input + right.input, false, true);
        if (!pair) continue;
        const output = winner.output - left.output - right.output + pair.output;
        if (output <= winner.output || output > MAX) continue;
        winner.legs[i] = pair.legs[0]!;
        winner.legs[j] = pair.legs[1]!;
        winner.output = output;
      }
      if (winner.output === before) break;
    }
  }
  return winner;
}

export const DEFAULT_ROUTES = 8;
export const EXTRA_SPLITS = 4;

export function venueRoutes(
  payer: Address,
  venues: readonly DexVenue[],
  intent: SwapIntent,
  maxLegs: 2 | 3 = 2,
  bounds?: PriceBounds,
  refine = false,
  optimizeRoutingFees = false,
) {
  if (maxLegs !== 2 && maxLegs !== 3) throw new RangeError("Expected two or three legs");
  const { lamports, units } = prepareSwap(intent);
  if (!venues.length || venues.length > 6) throw new RangeError("Expected one to six venues");
  if (new Set(venues.map((v) => v.id)).size !== venues.length) throw new Error("Duplicate venue ID");
  const markets = venues.map((v) => market(v, intent));
  const direct: Candidate[] = [],
    splits: Candidate[] = [];
  const total = intent.amountIn,
    min = intent.minimumAmountOut;
  function add(legs: Leg[], estimated: bigint, cost: bigint) {
    if (estimated < min || estimated > MAX || cost > MAX) return;
    (legs.length === 1 ? direct : splits).push({ legs, estimated, cost, score: estimated * lamports - cost * units });
  }
  markets.forEach((a, i) => {
    const leg = a.leg(total);
    if (leg) add([leg], leg.output, a.cost);
    if (min < 2n) return;
    for (let j = i + 1; j < markets.length; j++) {
      const b = markets[j]!;
      const best = bestPair(a, b, total, false, refine);
      if (best) add(best.legs, best.output, a.cost + b.cost);
      if (maxLegs === 3 && min >= 3n)
        for (const c of markets.slice(j + 1)) {
          const triple = bestTriple([a, b, c], total, refine);
          if (triple) add(triple.legs, triple.output, a.cost + b.cost + c.cost);
        }
    }
  });
  splits.sort((a, b) => (a.score > b.score ? -1 : a.score < b.score ? 1 : 0));
  // Keep the best pair as a fallback if the three-leg message does not fit.
  if (maxLegs === 3 && splits.length) {
    const other = splits.findIndex((s) => s.legs.length !== splits[0]!.legs.length);
    if (other > 1) splits.splice(1, 0, ...splits.splice(other, 1));
  }
  const allocations = new Map<string, SwapAllocation[]>();
  const routes: TransactionRoute[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const pending = [...direct, ...splits];
  const limit = DEFAULT_ROUTES + (optimizeRoutingFees ? EXTRA_SPLITS : 0);
  let leading: Leg[] | undefined;
  while (pending.length && routes.length < limit) {
    // Keep the original shortlist intact, including replacements for failed builds.
    // The leading splits often share a busy pool. Try omitting each of its
    // venues in turn, then try a completely separate set of pools.
    if (routes.length === DEFAULT_ROUTES && leading) {
      const choices = new Set<Candidate>();
      const omit = (legs: Leg[]) => {
        const candidate = pending.find((c) => c.legs.every((l) => !legs.some((leg) => leg.venue === l.venue)));
        if (candidate) choices.add(candidate);
      };
      for (const leg of leading) omit([leg]);
      omit(leading);
      pending.splice(0, pending.length, ...choices, ...pending.filter((c) => !choices.has(c)));
      leading = undefined;
    }
    const { legs, estimated, cost } = pending.shift()!;
    const id = JSON.stringify(legs.map((l) => l.venue.id));
    // Apportion the floor by expected credit. Give all remaining units to the last leg.
    let remaining = bounds?.minimum(estimated) ?? min,
      credit = estimated;
    const parts = legs.map(({ venue, input, output }, i) => {
      const share = (remaining * output) / credit || 1n;
      const upper = remaining - BigInt(legs.length - i - 1);
      const minimumAmountOut = share > upper ? upper : share;
      remaining -= minimumAmountOut;
      credit -= output;
      return { venue: venue.id, amountIn: input, estimatedAmountOut: output, minimumAmountOut };
    });
    try {
      const groups = legs.map(({ venue, input }, i) => {
        const [ix] = copyInstructions([venue.build(input, parts[i]!.minimumAmountOut)]);
        if (!ix || ix.programAddress !== venue.programAddress) throw new Error("Venue program mismatch");
        for (const token of [intent.source, intent.destination])
          if (!ix.accounts?.some((meta) => meta.address === token && isWritableRole(meta.role))) throw new Error("Missing writable trader token account");
        return [ix];
      });
      const { instructions } = batchLayout(payer, groups);
      const lookupTables = [...new Set(legs.flatMap((l) => l.venue.lookupTables ?? []))];
      const expiresAtSlot = quoteDeadline(
        legs.map((l) => l.venue),
        bounds,
      );
      const validFromSlot = legs.reduce((n, l) => ((l.venue.validFromSlot ?? 0n) > n ? l.venue.validFromSlot! : n), 0n);
      routes.push({ id, instructions, additionalCostLamports: cost, expiresAtSlot, lookupTables, ...(validFromSlot > 0n && { validFromSlot }) });
      allocations.set(id, parts);
      if (legs.length > 1) leading ??= legs;
    } catch (error) {
      skipped.push({ id, reason: error instanceof Error ? error.message : "Venue build failed" });
    }
  }
  if (!routes.length)
    throw new AggregateError(
      skipped.map((s) => new Error(s.reason)),
      "No viable venue routes",
    );
  return { routes, allocations, skipped };
}
