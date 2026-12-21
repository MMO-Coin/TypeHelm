import ts from "typescript";
import type { Local, Value } from "./shared.js";

const MAX = (1n << 64n) - 1n;
const K = ts.SyntaxKind;
type Bounds = { lo: bigint; hi: bigint };
type Scope = Map<string, Local>;
const full = { lo: 0n, hi: MAX };
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

function bare(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  return e;
}

/** Facts belong to a particular emitted value or immutable binding. A branch
 * gets its own scope, so a require inside it cannot narrow a sibling branch. */
export class MathV3 {
  private readonly known = new WeakMap<Value | Local, Bounds>();
  private readonly guards = new WeakMap<Scope, WeakMap<Local, Bounds>>();

  constructor(
    private readonly scales: Set<bigint>,
    private readonly direct = false,
  ) {}

  private bounds(v: Value | Local): Bounds {
    const known = this.known.get(v);
    if (known) return known;
    if (/^\d+ULL$/.test(v.c)) {
      const n = BigInt(v.c.slice(0, -3));
      if (n <= MAX) return { lo: n, hi: n };
    }
    return full;
  }

  bind(local: Local, v: Value): void {
    if (!local.mutable && local.type.kind === "int" && local.type.name === "u64") this.known.set(local, this.bounds(v));
  }

  private read(local: Local, scopes: Scope[]): Bounds {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const b = this.guards.get(scopes[i])?.get(local);
      if (b) return b;
    }
    return this.bounds(local);
  }

  load(local: Local, scopes: Scope[], v: Value): Value {
    if (!local.mutable) this.known.set(v, this.read(local, scopes));
    return v;
  }

  require(node: ts.CallExpression, scopes: Scope[], lookup: (name: string) => Local | undefined): void {
    const scope = scopes.at(-1);
    if (!scope || !node.parent || !ts.isExpressionStatement(node.parent) || !ts.isBlock(node.parent.parent)) return;
    const visit = (input: ts.Expression): void => {
      const e = bare(input);
      if (!ts.isBinaryExpression(e)) return;
      const op = e.operatorToken.kind;
      if (op === K.AmpersandAmpersandToken) {
        visit(e.left);
        visit(e.right);
        return;
      }
      const lhs = bare(e.left),
        rhs = bare(e.right);
      if (!ts.isIdentifier(lhs) || !ts.isBigIntLiteral(rhs)) return;
      const l = lookup(lhs.text);
      if (!l || l.mutable || l.type.kind !== "int" || l.type.name !== "u64" || !/^(arg_|l_|p_)\w+$/.test(l.c)) return;
      const n = BigInt(rhs.text.slice(0, -1).replace(/_/g, ""));
      let { lo, hi } = this.read(l, scopes);
      if (op === K.LessThanEqualsToken) hi = min(hi, n);
      else if (op === K.LessThanToken) hi = min(hi, n - 1n);
      else if (op === K.GreaterThanEqualsToken) lo = max(lo, n);
      else if (op === K.GreaterThanToken) lo = max(lo, n + 1n);
      else if (op === K.EqualsEqualsEqualsToken) {
        lo = max(lo, n);
        hi = min(hi, n);
      } else return;
      if (lo > hi) return;
      let facts = this.guards.get(scope);
      if (!facts) this.guards.set(scope, (facts = new WeakMap()));
      facts.set(l, { lo, hi });
    };
    visit(node.arguments[0]);
  }

  /** Emit a plain operation only when the full interval fits. A checked result
   * used later is bounded by the intersection with u64 on its success path. */
  arithmetic(op: ts.BinaryOperator, x: Value, y: Value, out: Value): string | undefined {
    const a = this.bounds(x),
      b = this.bounds(y);
    let lo = 0n,
      hi = MAX;
    switch (op) {
      case K.PlusToken:
        lo = a.lo + b.lo;
        hi = a.hi + b.hi;
        break;
      case K.MinusToken:
        lo = a.lo - b.hi;
        hi = a.hi - b.lo;
        break;
      case K.AsteriskToken:
        lo = a.lo * b.lo;
        hi = a.hi * b.hi;
        break;
      case K.AmpersandToken:
        hi = min(a.hi, b.hi);
        break;
      case K.SlashToken:
      case K.PercentToken:
        if (!b.lo) return;
        hi = op === K.SlashToken ? a.hi / b.lo : min(a.hi, b.hi - 1n);
        break;
      default:
        return;
    }
    if (lo <= MAX && hi >= 0n) this.known.set(out, { lo: max(lo, 0n), hi: min(hi, MAX) });
    if (lo >= 0n && hi <= MAX) return `${out.c} = (uint64_t)(${x.c}) ${ts.tokenToString(op)} (uint64_t)(${y.c});`;
  }

  ratio(x: Value, y: Value, z: Value, ceil: boolean, out: Value): string | undefined {
    const a = this.bounds(x),
      b = this.bounds(y),
      c = this.bounds(z);
    if (!c.lo) return;
    const top = a.hi * b.hi;
    const limit = (top + (ceil ? c.lo - 1n : 0n)) / c.lo;
    this.known.set(out, { lo: 0n, hi: min(limit, MAX) });
    if (top + (ceil ? c.hi - 1n : 0n) <= MAX) {
      const bias = ceil ? ` + ((uint64_t)(${z.c}) - 1ULL)` : "";
      return `${out.c} = ((uint64_t)(${x.c}) * (uint64_t)(${y.c})${bias}) / (uint64_t)(${z.c});`;
    }
    // With rate <= scale the result is at most the amount. For larger
    // scales prove the remainder product and rounding bias fit separately.
    const rateMax = min(a.hi, b.hi);
    const tailMax = (c.hi - 1n) * (rateMax + (ceil ? 1n : 0n));
    if ((c.hi <= 1n << 32n || (this.direct && tailMax <= MAX)) && rateMax <= c.lo) {
      const [amount, rate] = (this.direct ? b.hi <= a.hi : b.hi <= c.lo) ? [x, y] : [y, x];
      return `${out.c} = ts_fraction(${amount.c}, ${rate.c}, ${z.c}, ${ceil});`;
    }
    if (c.lo !== c.hi || ceil || c.lo <= 0xffffffffn) return;
    // Limit code growth for programs with many distinct scales.
    if (!this.scales.has(c.lo) && this.scales.size >= 4) return;
    this.scales.add(c.lo);
    return `TS_TRY(ts_scale_${c.lo}(${x.c}, ${y.c}, &${out.c}));`;
  }
}

// For a decimal scale B^2 and factors <= B^2, the middle sum fits in
// 2*B^2+B. Keep the low product's carry before dividing a second time.
function decimalProduct(scale: bigint): string {
  let base = 10n;
  while (base * base < scale) base *= 10n;
  if (base * base !== scale || 2n * scale + base > MAX) return "";
  return `
  if (b == ${scale}ULL) return a;
  if (a < ${scale}ULL && b < ${scale}ULL) {
    const uint64_t unit = ${base}ULL;
    uint64_t ah=a/unit, al=a%unit, bh=b/unit, bl=b%unit;
    return ah*bh + (ah*bl + al*bh + (al*bl)/unit)/unit;
  }`;
}

/** Reuse a constant divisor across calls. Keep the factor and error status
 * in the v3 register pair, including when the product needs both words. */
export function scaleHelpers(scales: Set<bigint>, direct = false): string[] {
  return [...scales].map(
    (c) => `static __attribute__((noinline, unused)) unsigned __int128 ts_scale_result_${c}(uint64_t a, uint64_t b) {
  if (a == ${c}ULL) return b;
  if (a == 0 || b == 0) return 0;${direct ? decimalProduct(c) : ""}
  uint64_t value = 0;
  uint64_t status = ts_ratio_impl(a, b, ${c}ULL, false, &value);
  return ((unsigned __int128)status << 64) | value;
}
static inline __attribute__((always_inline)) uint64_t ts_scale_${c}(uint64_t a, uint64_t b, uint64_t *out) {
  unsigned __int128 r = ts_scale_result_${c}(a, b);
  *out = (uint64_t)r;
  return r >> 64;
}
`,
  );
}
