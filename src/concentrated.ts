const Q = 1n << 64n;
const U64 = Q - 1n;
const U128 = Q * Q - 1n;
const SCALE = 1_000_000n;
const ceil = (a: bigint, b: bigint) => (a + b - 1n) / b;

// Generate the powers of sqrt(1.0001) once with extra precision. Whirlpool
// multiplies the selected factors in Q96 for positive ticks and Q64 otherwise.
function powers(inverse: boolean) {
  const shift = inverse ? 64n : 96n;
  const one = 1n << 256n;
  const ratio = (one * one * (inverse ? 10000n : 10001n)) / (inverse ? 10001n : 10000n);
  let base = one * 2n;
  for (;;) {
    const next = (base + ratio / base) / 2n;
    if (next >= base) break;
    base = next;
  }
  return Array.from({ length: 19 }, () => {
    const factor = base >> (256n - shift);
    base = (base * base) / one;
    return factor;
  });
}
const positive = powers(false),
  negative = powers(true);
export function tickPrice(index: number) {
  if (!Number.isInteger(index) || Math.abs(index) > 443636) throw new RangeError("Invalid tick index");
  const bits = index > 0 ? 96n : 64n;
  const factors = index > 0 ? positive : negative;
  let price = 1n << bits;
  for (let i = 0, t = Math.abs(index); t; i++, t >>= 1) if (t & 1) price = (price * factors[i]!) >> bits;
  return price >> (bits - 64n);
}

export interface ConcentratedLiquidity {
  sqrtPriceX64: bigint;
  liquidity: bigint;
  feeMillionths: bigint;
  aToB: boolean;
  /** Initialized ticks in swap order. Net liquidity is defined for increasing prices. */
  ticks: readonly { index: number; liquidityNet: bigint }[];
  /** Inclusive edge of the loaded arrays in the direction of the trade. */
  endTick: number;
}

/** Exact input with a fixed input fee, no token transfer fees and Whirlpool tick rounding. */
export function concentratedLiquidityQuote(pool: ConcentratedLiquidity) {
  const { sqrtPriceX64, liquidity, feeMillionths: fee, aToB, endTick } = pool;
  if (
    typeof aToB !== "boolean" ||
    typeof fee !== "bigint" ||
    fee < 0n ||
    fee >= SCALE ||
    typeof liquidity !== "bigint" ||
    liquidity < 0n ||
    liquidity > U128 ||
    typeof sqrtPriceX64 !== "bigint" ||
    sqrtPriceX64 < tickPrice(-443636) ||
    sqrtPriceX64 > tickPrice(443636)
  )
    throw new RangeError("Invalid concentrated liquidity");
  let p = sqrtPriceX64,
    l = liquidity,
    cost = 0n,
    out = 0n;
  const ranges: { p: bigint; l: bigint; cost: bigint; out: bigint }[] = [];
  let previous: number | undefined;
  const edges = pool.ticks.at(-1)?.index === endTick ? pool.ticks : [...pool.ticks, { index: endTick, liquidityNet: 0n }];
  for (const { index, liquidityNet } of edges) {
    const target = tickPrice(index);
    if (
      typeof liquidityNet !== "bigint" ||
      liquidityNet < -(1n << 127n) ||
      liquidityNet >= 1n << 127n ||
      previous === index ||
      (aToB ? target > p : target < p)
    )
      throw new RangeError("Invalid tick sequence");
    previous = index;
    const delta = aToB ? p - target : target - p;
    if (delta && l) {
      const required = aToB ? ceil(l * delta * Q, p * target) : ceil(l * delta, Q);
      ranges.push({ p, l, cost, out });
      cost += ceil(required * SCALE, SCALE - fee);
      out += aToB ? (l * delta) / Q : (l * delta * Q) / (p * target);
    }
    p = target;
    l += aToB ? -liquidityNet : liquidityNet;
    if (l < 0n || l > U128) throw new RangeError("Impossible tick liquidity");
  }
  return (input: bigint) => {
    if (typeof input !== "bigint" || input <= 0n || input > U64) throw new RangeError("Invalid input");
    if (input > cost) return null;
    if (input === cost) return out <= U64 ? out : null;
    let lo = 0,
      hi = ranges.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ranges[mid]!.cost <= input) lo = mid;
      else hi = mid - 1;
    }
    const r = ranges[lo]!;
    const net = ((input - r.cost) * (SCALE - fee)) / SCALE;
    const next = aToB ? ceil(r.l * r.p * Q, r.l * Q + net * r.p) : r.p + (net * Q) / r.l;
    const credit = r.out + (aToB ? (r.l * (r.p - next)) / Q : (r.l * (next - r.p) * Q) / (next * r.p));
    return credit <= U64 ? credit : null;
  };
}
