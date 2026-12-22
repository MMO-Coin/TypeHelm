import type { Assembler } from "./assembler.js";
import { CALL, EXIT, IMM, JA, MOV, type Instruction } from "./isa.js";

// Internal v3 calling convention: r1, r2, r3 are the two factors and
// divisor. Return the quotient in r0 and an error code in r1. The VM
// preserves r6..r9. All scratch values here live in registers.
export function ratios(
  a: Assembler,
  fusion = false,
  dispatch = false,
  decode = false,
  reduce = false,
  specialize = false,
  pool = false,
  division = false,
  claim = false,
  operations = false,
  smallCode = false,
  blend = false,
  tune = false,
  scale = false,
) {
  const { ins, literal, code, bind, fail } = a;
  let needsCeil = !reduce;
  const wide: Instruction[] = [];
  const positive: Instruction[] = [];
  const shares: Instruction[] = [];
  const pairs: Instruction[] = [];
  function pair() {
    pairs.push(ins(CALL, 0, 1));
  }
  const residuals: Instruction[] = [];
  const positiveShares: Instruction[] = [];
  const powers = new Map<number, Instruction[]>();
  function power(unit: number) {
    let sites = powers.get(unit);
    if (!sites) powers.set(unit, (sites = []));
    sites.push(ins(CALL, 0, 1));
  }
  function share(residual: boolean, positiveShare: boolean) {
    const entry = positiveShare ? positiveShares : residual ? residuals : shares;
    entry.push(ins(CALL, 0, 1));
  }
  const decimals = new Map<number, Instruction[]>();
  const bounded = new Map<number, Instruction[]>();
  // Both operands are known to be at most unit^2. The result fits in a
  // u64, so the caller needs neither the divisor nor an error register.
  function fixed(unit: number, square: boolean) {
    const key = square ? -unit : unit;
    let sites = bounded.get(key);
    if (!sites) bounded.set(key, (sites = []));
    sites.push(ins(CALL, 0, 1));
  }
  // v3 MOV32 zero-extends the low digit. The previous sequence first
  // copied the full word and then masked it with r8.
  function low(dst: number, src: number) {
    if (fusion) ins(0xbc, dst, src);
    else {
      if (dst !== src) ins(MOV, dst, src);
      ins(0x5f, dst, 8);
    }
  }
  function emit(scale: bigint | undefined, ceil: boolean, square = false, nonzero = false) {
    let unit = 10n;
    if (scale && !ceil) while (unit * unit < scale) unit *= 10n;
    if (!ceil && scale === unit * unit && 2n * scale + unit <= 0xffffffffffffffffn && unit <= 0x7fffffffn) {
      const key = square ? -Number(unit) : Number(unit);
      let group = decimals.get(key);
      if (!group) decimals.set(key, (group = []));
      group.push(ins(CALL, 0, 1));
    } else {
      if (ceil) needsCeil = true;
      ins(IMM, 4, 0, ceil ? 1 : 0);
      (nonzero ? positive : wide).push(ins(CALL, 0, 1));
    }
    if (!nonzero && (scale === undefined || scale === 0n)) fail(ins(0x15, 1, 0, 5101), 5101, "division by zero");
    fail(ins(0x55, 1), 5100, "arithmetic overflow");
  }
  function ok() {
    ins(IMM, 1);
    ins(EXIT);
  }
  function decimal(unit: number, square: boolean, proven = false) {
    // Split both factors at sqrt(scale). The low product contributes a
    // carry to the middle sum before the final division.
    const large = proven ? [] : [ins(0x2d, 1, 3)];
    if (!square && !proven) large.push(ins(0x2d, 2, 3));
    const identity = proven ? undefined : ins(0x1d, 1, 3);
    ins(MOV, 4, 1);
    ins(0x97, 4, 0, unit);
    ins(0x37, 1, 0, unit);
    // In the bounded path the high digit equals unit only at exactly
    // unit^2. The product divided by the scale is then the second factor.
    const atScale = proven && !specialize ? ins(0x15, 1, 0, unit) : undefined;
    if (square) {
      // (hi * unit + lo)^2 has two identical cross products.
      ins(MOV, 0, 1);
      ins(0x2f, 0, 1);
      ins(0x2f, 1, 4);
      ins(0x0f, 1, 1);
      ins(0x2f, 4, 4);
    } else {
      ins(MOV, 5, 2);
      ins(0x97, 5, 0, unit);
      ins(0x37, 2, 0, unit);
      ins(MOV, 0, 1);
      ins(0x2f, 0, 2);
      ins(0x2f, 1, 5);
      ins(0x2f, 2, 4);
      ins(0x0f, 1, 2);
      ins(0x2f, 4, 5);
    }
    ins(0x37, 4, 0, unit);
    ins(0x0f, 1, 4);
    ins(0x37, 1, 0, unit);
    ins(0x0f, 0, 1);
    if (proven && specialize) {
      ins(EXIT);
      return;
    }
    if (atScale) {
      ins(EXIT);
      bind(atScale);
      ins(MOV, 0, 2);
      ins(EXIT);
      return;
    }
    ok();
    bind(identity!);
    ins(MOV, 0, 2);
    ok();
    bind(...large);
    ins(IMM, 4);
    wide.push(ins(JA));
  }

  // Divide the upper word r5 followed by one 32-bit digit by the
  // normalized divisor (high r9, low r6). As in ts_div_digit, the
  // estimate can be at most two too large. Stop on a remainder carry.
  function digit(input: number, quotient: number, high: boolean) {
    ins(MOV, quotient, 5);
    ins(0x3f, quotient, 9);
    const rem = decode ? 5 : 2;
    if (!decode) ins(MOV, 2, 5);
    ins(0x9f, rem, 9);
    ins(0x67, rem, 0, 32);
    ins(0x4f, rem, input);
    const retry = code.length;
    const oversized = ins(0x2d, quotient, 8);
    // After the last oversized trial, the final digit can consume the
    // low divisor limb. Only the high digit needs that limb again.
    const product = tune && !high ? 6 : 7;
    if (product === 6) ins(0x2f, 6, quotient);
    else {
      ins(MOV, 7, quotient);
      ins(0x2f, 7, 6);
    }
    const exact = ins(0xbd, product, rem);
    const corrected: Instruction[] = [];
    if (pool) {
      // A normalized divisor bounds the trial digit to at most two
      // above the quotient. Once the digit fits in 32 bits its product
      // fits too. The deficit tells us whether to subtract one or two.
      ins(0x07, quotient, 0, -1);
      ins(0x1f, product, rem);
      if (high) ins(MOV, rem, 3);
      const once = ins(0xbd, product, 3);
      ins(0x07, quotient, 0, -1);
      // The caller subtracts r7 modulo 2^64 to get the remainder.
      if (high) ins(0x0f, rem, 3);
      corrected.push(once, ins(JA));
    }
    bind(oversized);
    ins(0x07, quotient, 0, -1);
    ins(MOV, 7, 9);
    ins(0x67, 7, 0, 32);
    ins(0x0f, rem, 7);
    ins(0x3d, rem, 7).target = retry;
    if (decode && high) {
      // On carry the corrected digit fits without another comparison.
      // Recompute its low product, which the carry test overwrote.
      ins(MOV, 7, quotient);
      ins(0x2f, 7, 6);
    }
    bind(exact, ...corrected);
  }
  function upperProduct(maskReady = false) {
    if (!maskReady) {
      if (fusion) ins(0xb4, 8, 0, -1);
      else literal(8, 0xffffffffn);
    }
    low(6, 1);
    ins(0x77, 1, 0, 32);
    low(7, 2);
    ins(0x77, 2, 0, 32);
    ins(MOV, 5, 1);
    ins(0x2f, 5, 2);
    ins(0x2f, 1, 7);
    ins(0x2f, 2, 6);
    ins(0x2f, 6, 7);
    ins(0x77, 6, 0, 32);
    ins(0x0f, 1, 6);
    if (claim) {
      // Sum the cross products in one register. A carry contributes
      // exactly 2^32 to the upper word after the middle limb is removed.
      ins(0x0f, 1, 2);
      const fits = ins(0x3d, 1, 2);
      ins(0x0f, 5, 8);
      ins(0x07, 5, 0, 1);
      bind(fits);
      ins(0x77, 1, 0, 32);
      ins(0x0f, 5, 1);
      return;
    }
    low(6, 1);
    ins(0x0f, 2, 6);
    ins(0x77, 1, 0, 32);
    ins(0x77, 2, 0, 32);
    ins(0x0f, 5, 1);
    ins(0x0f, 5, 2);
  }

  // Base and accumulator never exceed unit squared. Preserve them and the
  // exponent in callee-saved registers across the rounded products.
  function powerLoop(unit: number) {
    literal(0, BigInt(unit) ** 2n);
    const done = [ins(0x15, 2), ins(0x1d, 1, 0)];
    ins(MOV, 6, 1);
    ins(MOV, 7, 2);
    // Every factor is at most unit squared. Use -1 to mark the
    // identity and copy the first selected factor without rounding.
    if (operations) ins(IMM, 8, 0, -1);
    else ins(MOV, 8, 0);
    const loop = code.length;
    const odd = ins(0x45, 7, 0, 1);
    const even = ins(JA);
    bind(odd);
    if (operations) ins(MOV, 0, 6);
    const first = operations ? ins(0x15, 8, 0, -1) : undefined;
    ins(MOV, 1, 8);
    ins(MOV, 2, 6);
    fixed(unit, false);
    if (first) bind(first);
    done.push(ins(0x15, 0));
    ins(MOV, 8, 0);
    bind(even);
    ins(0x77, 7, 0, 1);
    const last = ins(0x15, 7);
    ins(MOV, 1, 6);
    fixed(unit, true);
    // If the factor rounds to zero, some remaining set bit must use it.
    done.push(ins(0x15, 0));
    ins(MOV, 6, 0);
    ins(JA).target = loop;
    bind(last);
    ins(MOV, 0, 8);
    bind(...done);
    ins(EXIT);
  }

  // r1=x, r2=y, r3=d, r4=c. Both x and c are at most d, and d>0.
  // Return floor(x*y/d) and floor(x*(d-c)/d) in r0 and r1.
  function pairBody() {
    const calls: Instruction[] = [];
    if (!pairs.length) return calls;
    const begin = code.length;
    bind(...pairs);
    ins(MOV, 7, 3);
    ins(0x1f, 7, 4);
    ins(0xb4, 8, 0, -1);
    const single = ins(0xbd, 3, 8);
    let large: Instruction;
    if (claim) {
      literal(5, (1n << 42n) - 1n);
      large = ins(0x2d, 3, 5);
      ins(MOV, 0, 2);
      ins(0x3f, 0, 3);
      ins(0x2f, 0, 1);
      ins(0x9f, 2, 3);

      // Start with the high 21 bits of x. Subtract the partial
      // quotient times d from the low product modulo 2^64. The exact
      // residual is below 2 * 2^21 * d, so it fits without a carry.
      ins(MOV, 4, 1);
      ins(0x77, 4, 0, 21);
      ins(MOV, 5, 4);
      ins(0x2f, 5, 2);
      ins(0x3f, 5, 3);
      ins(0x67, 5, 0, 21);
      ins(0x0f, 0, 5);
      ins(0x2f, 5, 3);
      ins(0x2f, 2, 1);
      ins(0x1f, 2, 5);
      ins(0x3f, 2, 3);
      ins(0x0f, 0, 2);
      // If the entire supply was redeemed the second quotient is zero.
      // Multiplication puts zero directly in the second result register.
      if (scale) ins(0x2f, 1, 7);
      const empty = scale ? ins(0x15, 7) : undefined;
      ins(0x2f, 4, 7);
      ins(0x3f, 4, 3);
      ins(0x67, 4, 0, 21);
      ins(MOV, 5, 4);
      ins(0x2f, 5, 3);
      if (!scale) ins(0x2f, 1, 7);
      ins(0x1f, 1, 5);
      ins(0x3f, 1, 3);
      ins(0x0f, 1, 4);
      if (empty) bind(empty);
      ins(EXIT);
    } else {
      ins(MOV, 5, 3);
      ins(0x77, 5, 0, 42);
      large = ins(0x55, 5);
      // For B=2^21, x=H*B+L and z<=d<B², H*z and L*z are
      // below 2^63. The remainder times B plus L*z fits in u64.
      ins(MOV, 0, 2);
      ins(0x3f, 0, 3);
      ins(0x2f, 0, 1);
      ins(0x9f, 2, 3);
      ins(MOV, 4, 1);
      ins(0x77, 4, 0, 21);
      ins(0x57, 1, 0, 0x1fffff);
      function fraction(z: number, last: boolean) {
        const product = last ? 4 : 5;
        const low = last ? 1 : z;
        if (!last) ins(MOV, product, 4);
        ins(0x2f, product, z);
        ins(MOV, 6, product);
        ins(0x3f, 6, 3);
        ins(0x67, 6, 0, 21);
        ins(0x9f, product, 3);
        ins(0x67, product, 0, 21);
        ins(0x2f, low, last ? z : 1);
        ins(0x0f, low, product);
        ins(0x3f, low, 3);
        ins(0x0f, low, 6);
      }
      fraction(2, false);
      ins(0x0f, 0, 2);
      fraction(7, true);
      ins(EXIT);
    }
    bind(single);
    ins(MOV, 0, 2);
    ins(0x3f, 0, 3);
    ins(0x2f, 0, 1);
    ins(0x9f, 2, 3);
    ins(0x2f, 2, 1);
    ins(0x3f, 2, 3);
    ins(0x0f, 0, 2);
    ins(0x2f, 1, 7);
    ins(0x3f, 1, 3);
    ins(EXIT);
    bind(large);
    // Normalize once. The inner routine preserves r6..r9 and leaves
    // the normalized divisor in r3, so only the factors need reloading.
    const saved = scale ? 9 : 6;
    // The top bit already normalizes the divisor. In this case the
    // factor floor(MAX / d) is one and both multiplications are redundant.
    const normalized = scale && pairs.length === 1 ? ins(0xc5, 3) : undefined;
    ins(IMM, saved, 0, -1);
    ins(0x3f, saved, 3);
    ins(0x2f, 1, saved);
    ins(0x2f, 3, saved);
    if (normalized) bind(normalized);
    ins(MOV, saved, 1);
    ins(MOV, 0, 2);
    calls.push(ins(CALL, 0, 1));
    if (scale) {
      ins(MOV, 2, 7);
      ins(MOV, 7, 0);
      ins(MOV, 1, saved);
      ins(MOV, 0, 2);
    } else {
      ins(MOV, 9, 0);
      ins(MOV, 1, 6);
      ins(MOV, 2, 7);
      ins(MOV, 0, 7);
    }
    calls.push(ins(CALL, 0, 1));
    ins(MOV, 1, 0);
    ins(MOV, 0, scale ? 7 : 9);
    ins(EXIT);
    if (scale && pairs.length === 1) a.inlinePair(pairs[0], begin, code.length);
    return calls;
  }
  function finish() {
    for (const [unit, sites] of powers) {
      bind(...sites);
      powerLoop(unit);
    }
    for (const [unit, sites] of bounded) {
      bind(...sites);
      decimal(Math.abs(unit), unit < 0, true);
    }
    for (const [unit, sites] of decimals) {
      bind(...sites);
      decimal(Math.abs(unit), unit < 0);
    }
    // For x <= d and d > 0, multiply x and d by floor(MAX/d)
    // before forming the product. Both scaled values fit in u64, the
    // divisor is normalized, and floor(x*y/d) cannot exceed y.
    const normalizedPairs = pairBody();
    const hasWide = wide.length + positive.length > 0;
    let shared: number | undefined;
    let wideProduct: Instruction | undefined;
    if (shares.length || residuals.length || positiveShares.length || pairs.length) {
      const exits: Instruction[] = [];
      const narrow: Instruction[] = [];
      const products: Instruction[] = [];
      if (positiveShares.length) {
        // x is nonzero here. Divide the low word by x to test for a
        // lost high word, including when the second factor is zero.
        bind(...positiveShares);
        if (scale) {
          // With x > 0, y <= MAX / x is exactly the narrow product
          // condition. Preserve y in r0 on overflow for normalization.
          ins(IMM, 5, 0, -1);
          ins(0x3f, 5, 1);
          ins(MOV, 0, 2);
          products.push(ins(0xad, 5, 2));
          ins(0x2f, 0, 1);
        } else {
          ins(MOV, 0, 2);
          ins(0x2f, 0, 1);
          ins(MOV, 5, 0);
          ins(0x3f, 5, 1);
          products.push(ins(0x5d, 5, 2));
        }
        ins(0x3f, 0, 3);
        ins(EXIT);
      }
      if (residuals.length) {
        // d minus a redeemed amount can be tiny even with a large d.
        // Use the low word only after a successful exactness check.
        bind(...residuals);
        ins(MOV, 0, 2);
        exits.push(ins(0x15, 2));
        ins(0x2f, 0, 1);
        ins(MOV, 5, 0);
        ins(0x3f, 5, 2);
        narrow.push(ins(0x1d, 5, 1));
      }
      if (scale) {
        if (shares.length || residuals.length) {
          bind(...shares);
          ins(MOV, 0, 2);
          exits.push(ins(0x15, 2));
        }
        // A product that overflowed cannot have a zero factor.
        bind(...products);
        exits.push(ins(0x1d, 1, 3));
      } else {
        bind(...shares, ...products);
        ins(MOV, 0, 2);
        exits.push(ins(0x15, 2), ins(0x1d, 1, 3));
      }
      ins(0xb4, 8, 0, -1);
      const small = ins(0xbd, 3, 8);
      const top = scale && positiveShares.length && !shares.length && !residuals.length ? ins(0xc5, 3) : undefined;
      ins(IMM, 4, 0, -1);
      ins(0x3f, 4, 3);
      ins(0x2f, 1, 4);
      ins(0x2f, 3, 4);
      if (top) bind(top);
      bind(...normalizedPairs);
      ins(0x2f, 0, 1);
      // The size profile shares one high product between the two entry points.
      if (smallCode && hasWide) {
        if (needsCeil) ins(IMM, 4, 0, tune ? -1 : 0);
        wideProduct = ins(JA);
      } else upperProduct(true);
      // Use one normalized division routine for both entry points.
      // Only wide callers read r1 as a status code.
      if (pool && hasWide) shared = code.length;
      normalizedDivision();
      if (shared !== undefined) ins(IMM, 1);
      bind(...exits);
      ins(EXIT);
      // With x <= d <= UINT32_MAX the remainder product fits in u64.
      bind(small);
      ins(0x3f, 0, 3);
      ins(0x2f, 0, 1);
      ins(0x9f, 2, 3);
      ins(0x2f, 2, 1);
      ins(0x3f, 2, 3);
      ins(0x0f, 0, 2);
      ins(EXIT);
      if (narrow.length) {
        bind(...narrow);
        ins(0x3f, 0, 3);
        ins(EXIT);
      }
    }
    if (!hasWide) return;
    bind(...wide);
    const zero = wide.length ? ins(0x15, 3) : undefined;
    bind(...positive);
    if (fusion) {
      // Test the product before splitting into four partial products.
      // Round with the remainder, so adding d-1 cannot wrap the low word.
      // For y != 0 the low product divided by y equals x exactly
      // when no bits were lost. Reuse that product in both paths.
      if (reduce) {
        ins(MOV, 0, 1);
        ins(0x2f, 0, 2);
      }
      const empty = ins(0x15, 2);
      if (reduce) ins(MOV, 5, 0);
      else ins(IMM, 5, 0, -1);
      ins(0x3f, 5, 2);
      const high = ins(reduce ? 0x5d : 0x2d, 1, 5);
      bind(empty);
      if (!reduce) {
        ins(MOV, 0, 1);
        ins(0x2f, 0, 2);
      }
      if (needsCeil && blend) {
        // The product fits in r0 and the divisor is nonzero. For n > 0
        // ceil(n / d) = 1 + floor((n - 1) / d), including n = MAX.
        const floor = ins(0x15, 4);
        const zeroProduct = ins(0x15, 0);
        ins(0x07, 0, 0, -1);
        ins(0x3f, 0, 3);
        ins(0x07, 0, 0, 1);
        bind(zeroProduct);
        ok();
        bind(floor);
      } else if (needsCeil) {
        const floor = ins(0x15, 4);
        ins(MOV, 5, 0);
        ins(0x9f, 5, 3);
        const exact = ins(0x15, 5);
        ins(0x3f, 0, 3);
        ins(0x07, 0, 0, 1);
        ok();
        bind(floor, exact);
      }
      ins(0x3f, 0, 3);
      ok();
      bind(high);
    }
    // Form hi:lo in r5:r0 from four 32-bit partial products. The two
    // cross products include the carry from the preceding digit.
    if (!reduce) {
      ins(MOV, 0, 1);
      ins(0x2f, 0, 2);
    }
    if (division) {
      // Scale a single factor before forming the high product whenever
      // its bound makes the multiplication safe. The scaled divisor
      // has its top bit set, including for a one-word divisor.
      const ready = ins(0xc5, 3);
      const other = ins(0x2d, 1, 3);
      ins(IMM, 5, 0, -1);
      ins(0x3f, 5, 3);
      ins(0x2f, 1, 5);
      const scaled = ins(JA);
      bind(other);
      const fallback = ins(0x2d, 2, 3);
      ins(IMM, 5, 0, -1);
      ins(0x3f, 5, 3);
      ins(0x2f, 2, 5);
      bind(scaled);
      ins(0x2f, 0, 5);
      ins(0x2f, 3, 5);
      bind(ready, fallback);
    }
    if (tune && wideProduct && needsCeil && shared !== undefined) {
      // Checked callers pass 0 or 1. Normalized floors use -1, have
      // the mask in r8 and cannot overflow, so skip both checks.
      ins(0xb4, 8, 0, -1);
      bind(wideProduct);
      upperProduct(true);
      ins(0x15, 4, 0, -1).target = shared;
    } else {
      if (wideProduct) bind(wideProduct);
      upperProduct();
    }
    if (needsCeil) {
      const floor = ins(0x15, 4);
      ins(MOV, 4, 3);
      ins(0x07, 4, 0, -1);
      ins(0x0f, 0, 4);
      const noCarry = ins(0x3d, 0, 4);
      ins(0x07, 5, 0, 1);
      bind(floor, noCarry);
    }
    const overflow = ins(0x3d, 5, 3);
    if (!fusion) {
      const pair = ins(0x55, 5);
      ins(0x3f, 0, 3);
      ok();
      bind(pair);
    }
    const ready = claim ? ins(0xc5, 3) : undefined;
    const large = ins(0x2d, 3, 8);
    // A single-digit divisor needs just two ordinary divisions.
    ins(MOV, 1, 0);
    ins(0x77, 1, 0, 32);
    ins(0x67, 5, 0, 32);
    ins(0x4f, 5, 1);
    ins(MOV, 1, 5);
    ins(0x3f, 1, 3);
    ins(0x67, 1, 0, 32);
    ins(0x9f, 5, 3);
    ins(0x67, 5, 0, 32);
    low(0, 0);
    ins(0x4f, 0, 5);
    ins(0x3f, 0, 3);
    ins(0x4f, 0, 1);
    ok();
    bind(large);
    // Scale all three words by floor(MAX / divisor), at most 2^32-1.
    // The divisor's top bit is now set and the numerator still fits.
    // A set top bit means the divisor is normalized already.
    const top = ready ?? (dispatch ? ins(0xc5, 3) : undefined);
    ins(IMM, 1, 0, -1);
    ins(0x3f, 1, 3);
    const normalized = top ?? ins(0x15, 1, 0, 1);
    low(2, 0);
    ins(0x2f, 2, 1);
    ins(0x77, 2, 0, 32);
    ins(MOV, 4, 0);
    ins(0x77, 4, 0, 32);
    ins(0x2f, 4, 1);
    ins(0x0f, 4, 2);
    ins(0x77, 4, 0, 32);
    ins(0x2f, 5, 1);
    ins(0x0f, 5, 4);
    ins(0x2f, 0, 1);
    ins(0x2f, 3, 1);
    if (shared !== undefined) {
      normalized.target = shared;
      ins(JA).target = shared;
    } else {
      bind(normalized);
      normalizedDivision();
      ok();
    }
    if (zero) {
      bind(zero);
      ins(IMM, 1, 0, 5101);
      ins(EXIT);
    }
    bind(overflow);
    ins(IMM, 1, 0, 5100);
    ins(EXIT);
  }

  function normalizedDivision() {
    ins(MOV, 9, 3);
    ins(0x77, 9, 0, 32);
    low(6, 3);
    // In pool mode r2 holds each input digit, leaving r4 and r0
    // available as the final high and low quotient registers.
    const input = pool ? 2 : 4;
    ins(MOV, input, 0);
    ins(0x77, input, 0, 32);
    // With a full high digit, continue into the low digit without
    // jumping around the one-digit case.
    if (claim) {
      const both = ins(0x3d, 5, 9);
      ins(0x67, 5, 0, 32);
      ins(0x4f, 5, input);
      ins(IMM, 4);
      const tail = ins(JA);
      bind(both);
      digit(input, 4, true);
      ins(0x1f, 5, 7);
      ins(0x67, 4, 0, 32);
      bind(tail);
      low(2, 0);
      digit(2, 0, false);
      ins(0x4f, 0, 4);
      return;
    }
    const small = ins(0xad, 5, 9);
    digit(input, pool ? 4 : 1, true);
    if (decode) {
      // r5 already contains (high % divisorHigh) << 32 | digit,
      // including corrections. Subtract only quotient * divisorLow.
      ins(0x1f, 5, 7);
    } else {
      ins(0x67, 5, 0, 32);
      ins(0x4f, 5, 4);
    }
    if (!pool) ins(MOV, 4, 1);
    ins(0x67, 4, 0, 32);
    if (!decode) {
      ins(0x2f, 1, 3);
      ins(0x1f, 5, 1);
    }
    const second = ins(JA);
    bind(small);
    ins(0x67, 5, 0, 32);
    ins(0x4f, 5, input);
    ins(IMM, 4);
    bind(second);
    low(pool ? 2 : 0, 0);
    digit(pool ? 2 : 0, pool ? 0 : 1, false);
    if (!pool) ins(MOV, 0, 4);
    ins(0x4f, 0, pool ? 4 : 1);
  }
  return { emit, fixed, finish, share, power, pair };
}
