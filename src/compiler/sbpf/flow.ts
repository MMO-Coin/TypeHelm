import { powerShape } from "./power.js";
import { ratios } from "./ratio.js";
import { optimizeOperations, optimizeSettlement, reuseSum, simplifyGuards, preserveEntryZero } from "./operations.js";
import { promote } from "./promote.js";
import { partition, type Arm } from "./dispatch.js";
import ts from "typescript";
import type { ProgramModel, AccountParam, Helper } from "../model.js";
import { assembler, check, Unsupported } from "./assembler.js";
import { accounts } from "./accounts.js";
import { findBump, seedList, transfer, location, type Derived, type TransferFrame } from "./invoke.js";
import { CALL, EXIT, IMM, JA, MOV, writes, type Instruction } from "./isa.js";

const K = ts.SyntaxKind;
const MAX = (1n << 64n) - 1n;
const compare = new Map<ts.SyntaxKind, [number, number]>([
  [K.EqualsEqualsEqualsToken, [0x1d, 0x5d]],
  [K.ExclamationEqualsEqualsToken, [0x5d, 0x1d]],
  [K.LessThanToken, [0xad, 0x3d]],
  [K.LessThanEqualsToken, [0xbd, 0x2d]],
  [K.GreaterThanToken, [0x2d, 0xbd]],
  [K.GreaterThanEqualsToken, [0x3d, 0xad]],
]);
type Place = { base: number; offset: number; account?: AccountParam; writable: boolean };
type Range = { lo: bigint; hi: bigint };
const anyU64 = { lo: 0n, hi: MAX };
function unsignedLiteral(node: ts.Expression) {
  check(ts.isBigIntLiteral(node));
  const n = BigInt(node.text.slice(0, -1).replaceAll("_", ""));
  check(n <= MAX);
  return n;
}

export function flowV3(model: ProgramModel) {
  try {
    return lower(model);
  } catch (err) {
    if (!(err instanceof Unsupported)) throw err;
    return undefined;
  }
}

function lower(model: ProgramModel) {
  const finance = model.constants.get("SBPF_V3_FINANCE")?.value === true;
  const fusion = finance && model.constants.get("SBPF_V3_FUSION")?.value === true;
  const dispatch = fusion && model.constants.get("SBPF_V3_DISPATCH")?.value === true;
  const decode = dispatch && model.constants.get("SBPF_V3_DECODE")?.value === true;
  const reduce = decode && model.constants.get("SBPF_V3_REDUCE")?.value === true;
  const abi = reduce && model.constants.get("SBPF_V3_ABI")?.value === true;
  const specialize = abi && model.constants.get("SBPF_V3_FIXED")?.value === true;
  const pool = specialize && model.constants.get("SBPF_V3_POOL")?.value === true;
  const division = pool && model.constants.get("SBPF_V3_DIV")?.value === true;
  const raw = model.constants.get("SBPF_V3_RAW")?.value === true;
  const claim = division && model.constants.get("SBPF_V3_CLAIM")?.value === true;
  const operations = claim && model.constants.get("SBPF_V3_OPS")?.value === true;
  const settlement = operations && model.constants.get("SBPF_V3_SETTLE")?.value === true;
  const pack = settlement && model.constants.get("SBPF_V3_PACK")?.value === true;
  const trim = pack && model.constants.get("SBPF_V3_TRIM")?.value === true;
  const small = trim && model.constants.get("SBPF_V3_SMALL")?.value === true;
  const guard = trim && model.constants.get("SBPF_V3_GUARD")?.value === true;
  const blend = guard && model.constants.get("SBPF_V3_BLEND")?.value === true;
  const tune = blend && model.constants.get("SBPF_V3_TUNE")?.value === true;
  const fold = tune && model.constants.get("SBPF_V3_FOLD")?.value === true;
  const entry = fold && model.constants.get("SBPF_V3_ENTRY")?.value === true;
  const scale = entry && model.constants.get("SBPF_V3_SCALE")?.value === true;
  const comparisons: Instruction[] = [];
  const mintComparisons: Instruction[] = [];
  const mintSuffix: Instruction[] = [];
  const ix = model.instructions[0];
  check(model.instructions.length === 1 && !ix.fallback && ix.node.body && (finance || !model.helpers.size) && !model.generics.size);
  check(!ix.returns || (ix.returns.kind === "int" && ix.returns.name === "u64" && !ix.returns.f64));
  const a = assembler(model.constants.get("COMPACT_ERRORS")?.value === true, reduce, specialize);
  const { ins, bind, reserve, literal, fail, ptr } = a;
  const ac = accounts(a, model, division, settlement, pack, trim, fold);
  // Token owners sit 112 bytes past the key. Address that displacement
  // in the shared loads so each owner comparison can pass the key as is.
  const ownerBias = tune && small && ac.bias && ix.accounts.some((p) => p.kind.kind === "token") ? 120 - ac.bias : 0;
  const math = ratios(a, fusion, dispatch, decode, reduce, specialize, pool, division, claim, operations, small, blend, tune, scale);
  const bodyStart = a.code.length;
  let searches = 0;
  function countSearches(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ix.imports.get(node.expression.text) === "findProgramAddressBump") searches++;
    ts.forEachChild(node, countSearches);
  }
  if (settlement) countSearches(ix.node.body);
  const privateWords = new Set<number>();
  function temporary(n = 1) {
    const base = reserve(n * 8);
    if (fusion) for (let i = 0; i < n; i++) privateWords.add(base + i * 8);
    return base;
  }
  let values = 0,
    fractions = 0;
  let slots = new Map<string, Place>(),
    derived = new Map<string, Derived>();
  let ranges = new Map<string, Range>();
  check(ix.minArgsSize === ix.args.length * 8 && ix.minArgsSize <= 32000);
  for (const [i, arg] of ix.args.entries()) {
    check(arg.type.kind === "int" && arg.type.name === "u64" && !arg.type.f64);
    slots.set(arg.name, { base: 7, offset: (raw ? 0 : ix.discriminator.length) + i * 8, writable: false });
  }
  function field(node: ts.Expression) {
    check(ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression));
    check(!helper);
    const p = ac.named(node.expression.text),
      name = node.name.text;
    const f = ac.fields.get(p.name + "." + name);
    if (f) return { p, ...f };
    if (name === "key") return { p, offset: 8, kind: "pubkey" };
    if (p.kind.kind === "token") {
      if (name === "owner" || name === "mint") return { p, offset: name === "mint" ? 88 : 120, kind: "pubkey" };
      if (name === "amount") return { p, offset: 152, kind: "int" };
      if (name === "isFrozen") return { p, offset: 196, kind: "frozen" };
    }
    if (name === "lamports") return { p, offset: 72, kind: "int" };
    throw new Unsupported();
  }
  function place(node: ts.Expression): Place {
    if (ts.isIdentifier(node)) {
      const s = slots.get(node.text);
      check(s);
      return s;
    }
    const f = field(node);
    check(f.kind === "int");
    return {
      account: f.p,
      base: finance && f.p.index === 0 ? 6 : 9,
      offset: f.offset - ac.bias,
      writable: f.offset >= (raw ? 88 : 96) && f.p.kind.kind === "account" && f.p.kind.mut,
    };
  }
  function read(s: Place, reg: number) {
    if (s.account && s.base !== 6) ac.record(s.account, s.base);
    ins(0x79, reg, s.base, 0, s.offset);
  }
  function write(s: Place, reg: number) {
    if (s.account && s.base !== 6) ac.record(s.account, s.base);
    ins(0x7b, s.base, reg, 0, s.offset);
  }
  // Only local snapshots and arguments carry facts from require.
  // A store or CPI may change the account backing the original expression.
  let caps = new Set<string>();
  function capped(x: ts.Expression, d: ts.Expression) {
    return specialize && !helper && ts.isIdentifier(x) && ts.isIdentifier(d) && caps.has(x.text + ":" + d.text);
  }
  function refine(n: ts.Expression, truth = true): void {
    if (finance && ts.isParenthesizedExpression(n)) return refine(n.expression, truth);
    if (!ts.isBinaryExpression(n)) return;
    let op = n.operatorToken.kind;
    if (!truth) {
      if (op === K.GreaterThanToken) op = K.LessThanEqualsToken;
      else if (op === K.GreaterThanEqualsToken) op = K.LessThanToken;
      else if (op === K.LessThanToken) op = K.GreaterThanEqualsToken;
      else if (op === K.LessThanEqualsToken) op = K.GreaterThanToken;
      else return;
    }
    if (op === K.AmpersandAmpersandToken) {
      refine(n.left);
      refine(n.right);
      return;
    }
    // Relations are local to this branch. Track only immutable snapshots,
    // never mutable slots or account fields that a write could invalidate.
    if (
      specialize &&
      truth &&
      !helper &&
      ts.isIdentifier(n.left) &&
      ts.isIdentifier(n.right) &&
      slots.get(n.left.text)?.writable === false &&
      slots.get(n.right.text)?.writable === false
    ) {
      if (op === K.LessThanEqualsToken || op === K.LessThanToken) caps.add(n.left.text + ":" + n.right.text);
      if (op === K.GreaterThanEqualsToken || op === K.GreaterThanToken) caps.add(n.right.text + ":" + n.left.text);
    }
    if (!ts.isIdentifier(n.left) || !ts.isBigIntLiteral(n.right)) return;
    const name = n.left.text;
    if (!slots.has(name) || (!finance && slots.get(name)?.writable)) return;
    const old = ranges.get(name) ?? anyU64,
      b = unsignedLiteral(n.right);
    let { lo, hi } = old;
    if (fusion && op === K.EqualsEqualsEqualsToken) lo = hi = b;
    if (op === K.GreaterThanToken) lo = b + 1n;
    if (op === K.GreaterThanEqualsToken) lo = b;
    if (op === K.LessThanToken) hi = b - 1n;
    if (op === K.LessThanEqualsToken) hi = b;
    lo = lo > old.lo ? lo : old.lo;
    hi = hi < old.hi ? hi : old.hi;
    if (lo <= hi) ranges.set(name, { lo, hi });
  }
  // r0..r4 hold expression operands, r5 is arithmetic scratch. Stateful
  // syscalls only occur between expressions, with live locals in the frame.
  function arithmetic(n: ts.BinaryExpression, r: number, x: Range, right = n.right): Range {
    const op = n.operatorToken.kind;
    if (finance && ts.isBigIntLiteral(right)) {
      const value = unsignedLiteral(right);
      if (dispatch && value > 0n && (value & (value - 1n)) === 0n && (op === K.SlashToken || op === K.SlashEqualsToken)) {
        if (value !== 1n) ins(0x77, r, 0, value.toString(2).length - 1);
        return { lo: x.lo / value, hi: x.hi / value };
      }
      if (decode) {
        // Evaluate the left operand first, including any checks it needs.
        if (op === K.AsteriskToken || op === K.AsteriskEqualsToken) {
          if (value === 1n) return x;
          if (value === 0n) {
            ins(IMM, r);
            return { lo: 0n, hi: 0n };
          }
        }
        if ((op === K.PlusToken || op === K.PlusEqualsToken) && value <= 0x7fffffffn) {
          if (value === 0n) return x;
          ins(0x07, r, 0, Number(value));
          // A wrapped unsigned sum is strictly smaller than the addend.
          if (x.hi + value > MAX) fail(ins(0xa5, r, 0, Number(value)), 5100, "arithmetic overflow (" + location(n, true) + ")");
          return { lo: x.lo + value > MAX ? 0n : x.lo + value, hi: x.hi + value > MAX ? MAX : x.hi + value };
        }
        if ((op === K.MinusToken || op === K.MinusEqualsToken) && value === 0n) return x;
        if ((op === K.PercentToken || op === K.PercentEqualsToken) && value > 0n && x.hi < value) return x;
      }
      const k = Number(value);
      if (value <= 0x7fffffffn) {
        if (op === K.AsteriskToken || op === K.AsteriskEqualsToken) {
          if (x.hi * value > MAX) {
            literal(5, MAX / value);
            fail(ins(0x2d, r, 5), 5100, "arithmetic overflow (" + location(n, true) + ")");
          }
          ins(0x27, r, 0, k);
          return { lo: x.lo * value, hi: x.hi * value > MAX ? MAX : x.hi * value };
        }
        if (value > 0n && (op === K.SlashToken || op === K.SlashEqualsToken)) {
          ins(0x37, r, 0, k);
          return { lo: x.lo / value, hi: x.hi / value };
        }
        if (value > 0n && (op === K.PercentToken || op === K.PercentEqualsToken)) {
          ins(0x97, r, 0, k);
          return { lo: 0n, hi: value - 1n };
        }
        if ((op === K.PlusToken || op === K.PlusEqualsToken) && x.hi + value <= MAX) {
          ins(0x07, r, 0, k);
          return { lo: x.lo + value, hi: x.hi + value };
        }
        if (op === K.MinusToken || op === K.MinusEqualsToken) {
          if (x.lo < value) fail(ins(0xa5, r, 0, k), 5100, "arithmetic overflow (" + location(n, true) + ")");
          ins(0x17, r, 0, k);
          return { lo: x.lo >= value ? x.lo - value : 0n, hi: x.hi >= value ? x.hi - value : MAX };
        }
      }
    }
    const y = expr(right, r + 1);
    const overflow = (b: Instruction) => fail(b, 5100, "arithmetic overflow (" + location(n, true) + ")");
    if (op === K.PlusToken || op === K.PlusEqualsToken) {
      ins(0x0f, r, r + 1);
      if (x.hi + y.hi > MAX) overflow(ins(0xad, r, r + 1));
      return { lo: x.lo + y.lo, hi: x.hi + y.hi > MAX ? MAX : x.hi + y.hi };
    }
    if (op === K.MinusToken || op === K.MinusEqualsToken) {
      if (x.lo < y.hi && !capped(n.right, n.left)) overflow(ins(0xad, r, r + 1));
      ins(0x1f, r, r + 1);
      return { lo: x.lo >= y.hi ? x.lo - y.hi : 0n, hi: x.hi };
    }
    if (op === K.AsteriskToken || op === K.AsteriskEqualsToken) {
      if (x.hi * y.hi > MAX) {
        const zero = ins(0x15, r + 1);
        ins(IMM, 5, 0, -1);
        ins(0x3f, 5, r + 1);
        overflow(ins(0x2d, r, 5));
        bind(zero);
      }
      ins(0x2f, r, r + 1);
      return { lo: x.lo * y.lo, hi: x.hi * y.hi > MAX ? MAX : x.hi * y.hi };
    }
    const div = op === K.SlashToken || op === K.SlashEqualsToken;
    check(div || op === K.PercentToken || op === K.PercentEqualsToken);
    if (!y.lo) fail(ins(0x15, r + 1), 5101, "division by zero (" + location(n, true) + ")");
    ins(div ? 0x3f : 0x9f, r, r + 1);
    return { lo: 0n, hi: div ? x.hi / (y.lo || 1n) : y.hi ? y.hi - 1n : MAX };
  }
  function builtin(n: ts.CallExpression) {
    return ts.isIdentifier(n.expression) ? (helper ?? ix).imports.get(n.expression.text) : undefined;
  }
  // Helper arguments are snapshots. Inline a non-recursive, file-scope
  // u64 helper in an isolated scope with one final return. Neither a
  // temporary nor range information can escape to the caller.
  let helper: Helper | undefined;
  function inline(n: ts.CallExpression, r: number): Range {
    check(!helper && ts.isIdentifier(n.expression) && !slots.has(n.expression.text));
    const h = model.helpers.get(n.expression.text);
    check(
      h &&
        h.node.getSourceFile() === ix.node.getSourceFile() &&
        ts.isFunctionDeclaration(h.node) &&
        ts.isSourceFile(h.node.parent) &&
        h.node.name?.text === n.expression.text &&
        !h.noinline &&
        h.returns?.kind === "int" &&
        h.returns.name === "u64" &&
        !h.returns.f64 &&
        h.params.length === n.arguments.length,
    );
    const last = h.statements.at(-1);
    check(last && ts.isReturnStatement(last) && last.expression);
    const args = new Map<string, Place>(),
      facts = new Map<string, Range>();
    for (const [i, p] of h.params.entries()) {
      check(!p.inout && p.type.kind === "int" && p.type.name === "u64" && !p.type.f64 && !args.has(p.name));
      const value = expr(n.arguments[i], r);
      const s = { base: 10, offset: temporary(), writable: false };
      write(s, r);
      args.set(p.name, s);
      facts.set(p.name, value);
    }
    const shape = specialize && powerShape(h);
    if (shape && facts.get(h.params[0].name)!.hi <= shape.scale) {
      const restore = save(r);
      read(args.get(h.params[0].name)!, 1);
      read(args.get(h.params[1].name)!, 2);
      // Each source round consumes one low exponent bit. A last unused
      // square cannot fail because the base never exceeds the scale.
      if (facts.get(h.params[1].name)!.hi >= shape.limit) {
        if (shape.limit <= 0x80000000n) ins(0x57, 2, 0, Number(shape.limit - 1n));
        else {
          literal(5, shape.limit - 1n);
          ins(0x5f, 2, 5);
        }
      }
      math.power(shape.unit);
      if (r !== 0) ins(MOV, r, 0);
      restore();
      fractions += 2;
      return { lo: 0n, hi: shape.scale };
    }
    const saved = { slots, ranges, derived };
    const spill = save(r);
    helper = h;
    slots = args;
    ranges = facts;
    derived = new Map();
    for (const stmt of h.statements.slice(0, -1)) statement(stmt);
    const result = expr(last.expression, r);
    helper = undefined;
    ({ slots, ranges, derived } = saved);
    spill();
    return result;
  }
  function save(r: number) {
    const base = temporary(r);
    for (let i = 0; i < r; i++) ins(0x7b, 10, i, 0, base + i * 8);
    return () => {
      for (let i = 0; i < r; i++) ins(0x79, i, 10, 0, base + i * 8);
    };
  }
  // If q=floor(a*y/d), then ceil(q*d/y)=a-floor((a*y-q*d)/y).
  // Record q only for mirrored ratios of immutable instruction inputs.
  // Initialize the slot at their common block so a skipped floor cannot
  // supply a quotient. Zero is reserved for the ordinary path.
  type Cached = { offset: number; amount: ts.Identifier };
  const record = new Map<ts.CallExpression, Cached>();
  const inverse = new Map<ts.CallExpression, Cached>();
  const initial = new Map<ts.Block, number[]>();
  if (division) {
    const floors = new Map<string, ts.CallExpression>();
    const arg = (e: ts.Expression): e is ts.Identifier => ts.isIdentifier(e) && slots.get(e.text)?.base === 7;
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.arguments.length === 3) {
        const [x, y, d] = node.arguments;
        if (arg(y) && arg(d)) {
          if (builtin(node) === "mulDiv" && arg(x)) floors.set(y.text + ":" + d.text, node);
          if (builtin(node) === "mulDivCeil") {
            const first = floors.get(d.text + ":" + y.text);
            if (first && !record.has(first)) {
              const scope = ts.findAncestor(first, (parent) => ts.isBlock(parent) && parent.end >= node.end);
              if (!scope || !ts.isBlock(scope)) return;
              const offset = temporary();
              const item = { offset, amount: first.arguments[0] as ts.Identifier };
              record.set(first, item);
              inverse.set(node, item);
              initial.set(scope, [...(initial.get(scope) ?? []), offset]);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ix.node.body);
  }
  function ratio(n: ts.CallExpression, r: number, ceil: boolean): Range {
    const restore = save(r);
    const [left, right, denom] = n.arguments;
    if (fusion && ts.isBigIntLiteral(right) && ts.isBigIntLiteral(denom)) {
      const rate = unsignedLiteral(right),
        scale = unsignedLiteral(denom);
      if (scale > 0n && rate <= scale && scale <= 0x7fffffffn) {
        const x = expr(left, r);
        if (rate === 0n) ins(IMM, r);
        else if (rate !== scale) {
          const bias = ceil ? scale - 1n : 0n;
          if (x.hi * rate + bias <= MAX) {
            if (rate !== 1n) ins(0x27, r, 0, Number(rate));
            if (ceil) ins(0x07, r, 0, Number(bias));
            ins(0x37, r, 0, Number(scale));
          } else a.fraction(r, 5, Number(rate), Number(scale), ceil);
        }
        restore();
        return { lo: (x.lo * rate) / scale, hi: (x.hi * rate + (ceil ? scale - 1n : 0n)) / scale };
      }
    }
    const x = expr(left, 1);
    const square = ts.isIdentifier(left) && ts.isIdentifier(right) && left.text === right.text;
    const y = expr(right, 2);
    if (dispatch && !ceil && ts.isBigIntLiteral(denom)) {
      const cap = unsignedLiteral(denom);
      if (cap > 0n && x.hi <= cap && y.hi <= cap && x.hi * y.hi > MAX) {
        let unit = 10n;
        while (unit * unit < cap) unit *= 10n;
        if (unit * unit === cap && unit <= 1000000000n) {
          if (x.lo === cap) ins(MOV, 0, 2);
          else if (y.lo === cap) ins(MOV, 0, 1);
          else if (specialize && (x.hi <= unit || y.hi <= unit)) {
            // For a <= u, b <= u^2 split only b. Each partial product
            // fits and the final sum is bounded by u^2.
            const small = x.hi <= unit ? 1 : 2,
              large = 3 - small;
            ins(MOV, 0, large);
            ins(0x97, 0, 0, Number(unit));
            ins(0x2f, 0, small);
            ins(0x37, 0, 0, Number(unit));
            ins(0x37, large, 0, Number(unit));
            ins(0x2f, large, small);
            ins(0x0f, 0, large);
            ins(0x37, 0, 0, Number(unit));
          } else math.fixed(Number(unit), square);
          if (r !== 0) ins(MOV, r, 0);
          restore();
          return { lo: (x.lo * y.lo) / cap, hi: (x.hi * y.hi) / cap };
        }
      }
    }
    // Positive signed immediates avoid loading a scale into r3. The wide
    // helper still expects the divisor in r3, even when it is constant.
    const fixed = reduce && ts.isBigIntLiteral(denom) ? unsignedLiteral(denom) : 0n;
    const immediate = fixed > 0n && fixed <= 0x7fffffffn ? Number(fixed) : 0;
    const d = immediate ? { lo: fixed, hi: fixed } : expr(denom, 3);
    function divide(dst: number, remainder = false) {
      if (immediate) ins(remainder ? 0x97 : 0x37, dst, 0, immediate);
      else ins(remainder ? 0x9f : 0x3f, dst, 3);
    }
    function roundUp(dst: number) {
      if (!ceil) return;
      if (immediate) {
        if (immediate > 1) ins(0x07, dst, 0, immediate - 1);
      } else {
        ins(0x0f, dst, 3);
        ins(0x07, dst, 0, -1);
      }
    }
    const scale = d.lo === d.hi ? d.lo : undefined;
    const bias = ceil ? d.hi - 1n : 0n;
    let out = anyU64;
    if (d.lo > 0n && x.hi * y.hi + bias <= MAX) {
      ins(0x2f, 1, 2);
      roundUp(1);
      divide(1);
      if (r !== 1) ins(MOV, r, 1);
      out = { lo: (x.lo * y.lo) / d.hi, hi: (x.hi * y.hi + bias) / d.lo };
    } else if (d.lo > 0n && y.hi <= d.lo && (d.hi - 1n) * y.hi + bias <= MAX) {
      // Split the amount into quotient and remainder first. Only the
      // smaller product takes the bias and neither product can wrap.
      ins(MOV, 0, 1);
      divide(0, true);
      ins(0x2f, 0, 2);
      roundUp(0);
      divide(0);
      divide(1);
      ins(0x2f, 1, 2);
      ins(0x0f, 0, 1);
      if (r !== 0) ins(MOV, r, 0);
      out = { lo: 0n, hi: x.hi };
    } else if (!ceil && (d.lo > 0n || (pool && x.lo > 0n)) && capped(left, denom)) {
      // A positive share bounded by the supply proves a nonzero divisor.
      // Keep the narrow product probe for these newly proven ratios.
      let factor = right;
      while (ts.isParenthesizedExpression(factor)) factor = factor.expression;
      math.share(ts.isBinaryExpression(factor) && factor.operatorToken.kind === K.MinusToken, d.lo === 0n);
      if (r !== 0) ins(MOV, r, 0);
      out = { lo: 0n, hi: y.hi };
    } else {
      if (immediate) literal(3, fixed);
      const cached = ceil && d.lo > 0n && x.lo > 0n && !helper && inverse.get(n);
      let done: Instruction | undefined;
      if (cached) {
        ins(0x79, 5, 10, 0, cached.offset);
        const miss = ins(0x5d, 1, 5);
        read(place(cached.amount), 0);
        // The exact remainder is smaller than d. Subtracting the
        // low products modulo 2^64 therefore recovers it in full.
        ins(MOV, 4, 0);
        ins(0x2f, 4, 3);
        ins(0x2f, 1, 2);
        ins(0x1f, 4, 1);
        ins(0x3f, 4, 3);
        ins(0x1f, 0, 4);
        done = ins(JA);
        bind(miss);
      }
      math.emit(scale, ceil, fusion && square, pool && d.lo > 0n);
      if (done) bind(done);
      if (fusion && d.lo > 0n && (x.hi <= d.lo || y.hi <= d.lo)) out = { lo: 0n, hi: x.hi <= d.lo ? y.hi : x.hi };
      if (r !== 0) ins(MOV, r, 0);
    }
    restore();
    return out;
  }
  function expr(n: ts.Expression, r: number): Range {
    check(r <= 4 && ++values <= 2048);
    if (ts.isParenthesizedExpression(n)) return expr(n.expression, r);
    if (ts.isBigIntLiteral(n)) {
      const v = unsignedLiteral(n);
      literal(r, v);
      return { lo: v, hi: v };
    }
    if (ts.isBinaryExpression(n)) {
      check(n.operatorToken.kind < K.FirstAssignment);
      if (operations && ts.isBigIntLiteral(n.left) && (n.operatorToken.kind === K.PlusToken || n.operatorToken.kind === K.AsteriskToken))
        return arithmetic(n, r, expr(n.right, r), n.left);
      return arithmetic(n, r, expr(n.left, r));
    }
    if (ts.isCallExpression(n)) {
      const fn = builtin(n);
      if (finance && !fn) return inline(n, r);
      check((fn === "mulDiv" || fn === "mulDivCeil") && n.arguments.length === 3);
      if (finance) {
        fractions++;
        const result = ratio(n, r, fn === "mulDivCeil");
        const cache = record.get(n);
        if (cache) ins(0x7b, 10, r, 0, cache.offset);
        return result;
      }
      const rate = unsignedLiteral(n.arguments[1]),
        scale = unsignedLiteral(n.arguments[2]);
      check(scale > 0n && rate <= scale && scale <= 0x7fffffffn);
      expr(n.arguments[0], r);
      fractions++;
      a.fraction(r, 5, Number(rate), Number(scale), fn === "mulDivCeil");
      return anyU64;
    }
    if (decode && ts.isIdentifier(n)) {
      const fact = ranges.get(n.text);
      if (fact && fact.lo === fact.hi && fact.lo <= 0x7fffffffn) {
        literal(r, fact.lo);
        return fact;
      }
    }
    read(place(n), r);
    return ts.isIdentifier(n) ? (ranges.get(n.text) ?? anyU64) : anyU64;
  }
  // Return edges with the requested polarity. Bind short-circuit edges
  // before emitting their successor, including the fallthrough case.
  function condition(n: ts.Expression, truth = false): Instruction[] {
    if (ts.isParenthesizedExpression(n)) return condition(n.expression, truth);
    if (ts.isPrefixUnaryExpression(n) && n.operator === K.ExclamationToken) return condition(n.operand, !truth);
    if (ts.isPropertyAccessExpression(n)) {
      const f = field(n);
      check(f.kind === "frozen");
      ac.record(f.p, 1);
      ins(0x71, 2, 1, 0, f.offset - ac.bias);
      return [ins(truth ? 0x15 : 0x55, 2, 0, 2)];
    }
    check(ts.isBinaryExpression(n));
    const op = n.operatorToken.kind;
    if (op === K.AmpersandAmpersandToken || op === K.BarBarToken) {
      // For 0 < x <= bound, wrapping x - 1 puts zero above every
      // accepted value. Only fold repeated loads of the same local.
      const { left: l, right: r } = n;
      if (
        op === K.AmpersandAmpersandToken &&
        ts.isBinaryExpression(l) &&
        ts.isBinaryExpression(r) &&
        l.operatorToken.kind === K.GreaterThanToken &&
        r.operatorToken.kind === K.LessThanEqualsToken &&
        ts.isIdentifier(l.left) &&
        ts.isIdentifier(r.left) &&
        l.left.text === r.left.text &&
        ts.isBigIntLiteral(l.right) &&
        unsignedLiteral(l.right) === 0n &&
        ts.isBigIntLiteral(r.right) &&
        unsignedLiteral(r.right) <= 0x7fffffffn
      ) {
        expr(l.left, 0);
        // Test the live operand in place so later uses can keep its register.
        if (pack && !truth) return [ins(0x15, 0), ins(0x25, 0, 0, Number(unsignedLiteral(r.right)))];
        ins(0x07, 0, 0, -1);
        return [ins(truth ? 0xa5 : 0x35, 0, 0, Number(unsignedLiteral(r.right)))];
      }
      const short = op === K.BarBarToken;
      const left = condition(n.left, short),
        right = condition(n.right, truth);
      if (short === truth) return [...left, ...right];
      bind(...left);
      return right;
    }
    const pair = compare.get(op);
    check(pair);
    const branch = pair[truth ? 0 : 1];
    // A set-bit test branches directly without materializing the remainder.
    if (fusion && ts.isBigIntLiteral(n.right) && (branch === 0x1d || branch === 0x5d)) {
      const v = unsignedLiteral(n.right);
      const left = ts.isParenthesizedExpression(n.left) ? n.left.expression : n.left;
      if (
        operations &&
        v === 0n &&
        branch === 0x5d &&
        ts.isBinaryExpression(left) &&
        left.operatorToken.kind === K.PercentToken &&
        ts.isBigIntLiteral(left.right)
      ) {
        const d = unsignedLiteral(left.right);
        if (d > 1n && d <= 0x80000000n && (d & (d - 1n)) === 0n) {
          expr(left.left, 0);
          return [ins(0x45, 0, 0, Number(d - 1n))];
        }
      }
      if (
        ts.isBinaryExpression(left) &&
        left.operatorToken.kind === K.PercentToken &&
        ts.isBigIntLiteral(left.right) &&
        unsignedLiteral(left.right) === 2n &&
        v <= 1n
      ) {
        expr(left.left, 0);
        const odd = ins(0x45, 0, 0, 1);
        if ((branch === 0x1d) === (v === 1n)) return [odd];
        const even = ins(JA);
        bind(odd);
        return [even];
      }
    }
    if (ts.isPropertyAccessExpression(n.left) && field(n.left).kind === "pubkey") {
      const x = field(n.left),
        y = field(n.right);
      check(y.kind === "pubkey" && (branch === 0x1d || branch === 0x5d));
      if (guard && small && !raw) {
        ac.record(x.p, 1);
        ac.record(y.p, 2);
        if (blend && ac.bias && x.p.kind.kind === "token" && y.p.kind.kind === "token" && x.offset === 88 && y.offset === 88) {
          if (fold && branch === 0x1d) {
            // A mismatch proves inequality. An equal first word must
            // still go through the other 24 bytes of the comparator.
            ins(0x79, 3, 1, 0, x.offset - ac.bias);
            ins(0x79, 4, 2, 0, y.offset - ac.bias);
            const different = ins(0x5d, 3, 4);
            ptr(1, 1, x.offset - ac.bias - ownerBias);
            ptr(2, 2, y.offset - ac.bias);
            mintSuffix.push(ins(CALL, 0, 1));
            const equal = ins(0x15, 0);
            bind(different);
            return [equal];
          }
          mintComparisons.push(ins(CALL, 0, 1));
        } else {
          ptr(1, 1, x.offset - ac.bias - ownerBias);
          ptr(2, 2, y.offset - ac.bias);
          comparisons.push(ins(CALL, 0, 1));
        }
        return [ins(branch === 0x5d ? 0x55 : 0x15, 0)];
      }
      const lhs = fusion && x.p.index === 0 ? 6 : 1;
      const rhs = fusion && y.p.index === 0 ? 6 : 2;
      if (lhs !== 6) ac.record(x.p, 1);
      if (rhs !== 6) ac.record(y.p, 2);
      const different: Instruction[] = [];
      for (let j = 0; j < 32; j += 8) {
        ins(0x79, 3, lhs, 0, x.offset + j - ac.bias);
        ins(0x79, 4, rhs, 0, y.offset + j - ac.bias);
        different.push(ins(0x5d, 3, 4));
      }
      if (branch === 0x5d) return different;
      const equal = ins(JA);
      bind(...different);
      return [equal];
    }
    expr(n.left, 0);
    if (finance && ts.isBigIntLiteral(n.right) && unsignedLiteral(n.right) <= 0x7fffffffn) return [ins(branch - 8, 0, 0, Number(unsignedLiteral(n.right)))];
    expr(n.right, 1);
    return [ins(branch, 0, 1)];
  }
  const cpi: { frame?: TransferFrame } | undefined = finance ? {} : undefined;
  const serializers: (() => void)[] = [];
  // Only a local compared with a literal is safe to discard. An expression
  // with an account load or checked arithmetic must still be evaluated.
  function proven(n: ts.Expression): boolean {
    if (ts.isParenthesizedExpression(n)) return proven(n.expression);
    if (!ts.isBinaryExpression(n) || !ts.isIdentifier(n.left) || !ts.isBigIntLiteral(n.right)) return false;
    const r = ranges.get(n.left.text);
    if (!r) return false;
    const v = unsignedLiteral(n.right);
    switch (n.operatorToken.kind) {
      case K.LessThanToken:
        return r.hi < v;
      case K.LessThanEqualsToken:
        return r.hi <= v;
      case K.GreaterThanToken:
        return r.lo > v;
      case K.GreaterThanEqualsToken:
        return r.lo >= v;
      default:
        return false;
    }
  }
  // Flatten a conjunction only when all terms are token-owner equality
  // checks. Each pair compares two owners to the same authority key.
  // A failed comparison still branches to the original require error.
  const pairedOwners: Instruction[] = [];
  function ownerPairs(node: ts.Expression) {
    if (!entry || !small || ac.bias !== 8 || !ownerBias) return;
    const terms: { token: AccountParam; key: AccountParam }[] = [];
    function collect(e: ts.Expression): boolean {
      if (ts.isParenthesizedExpression(e)) return collect(e.expression);
      if (!ts.isBinaryExpression(e)) return false;
      if (e.operatorToken.kind === K.AmpersandAmpersandToken) return collect(e.left) && collect(e.right);
      if (e.operatorToken.kind !== K.EqualsEqualsEqualsToken || !ts.isPropertyAccessExpression(e.left) || !ts.isPropertyAccessExpression(e.right)) return false;
      if (e.left.name.text !== "owner" || e.right.name.text !== "key") return false;
      const x = field(e.left),
        y = field(e.right);
      if (x.p.kind.kind !== "token" || x.offset !== 120 || y.offset !== 8) return false;
      terms.push({ token: x.p, key: y.p });
      return true;
    }
    if (!collect(node) || terms.length < 4 || terms.length % 2 || terms.some((t, i) => i % 2 && t.key !== terms[i - 1].key)) return;
    const edges: Instruction[] = [];
    for (let i = 0; i < terms.length; i += 2) {
      ac.record(terms[i].token, 1);
      ac.record(terms[i].key, 2);
      ac.record(terms[i + 1].token, 3);
      pairedOwners.push(ins(CALL, 0, 1));
      edges.push(ins(0x55, 0));
    }
    return edges;
  }
  // The key comparator does not change r1. For a conjunction of fields
  // on one state account, advance that pointer instead of loading the
  // same account table slot again. No calls or joins between terms.
  function stateKeys(node: ts.Expression) {
    if (!scale || !small || ac.bias !== 8 || !ownerBias) return;
    const terms: { state: AccountParam; offset: number; key: AccountParam }[] = [];
    function collect(e: ts.Expression): boolean {
      if (ts.isParenthesizedExpression(e)) return collect(e.expression);
      if (!ts.isBinaryExpression(e)) return false;
      if (e.operatorToken.kind === K.AmpersandAmpersandToken) return collect(e.left) && collect(e.right);
      if (e.operatorToken.kind !== K.EqualsEqualsEqualsToken || !ts.isPropertyAccessExpression(e.left) || !ts.isPropertyAccessExpression(e.right)) return false;
      if (e.right.name.text !== "key") return false;
      const x = field(e.left),
        y = field(e.right);
      if (x.p.kind.kind !== "account" || x.kind !== "pubkey" || y.kind !== "pubkey" || y.offset !== 8) return false;
      terms.push({ state: x.p, offset: x.offset, key: y.p });
      return true;
    }
    if (!collect(node) || terms.length < 2 || terms.some((t) => t.state !== terms[0].state)) return;
    ac.record(terms[0].state, 1);
    let previous = ac.bias + ownerBias;
    return terms.map(({ offset, key }) => {
      ac.record(key, 2);
      ptr(1, 1, offset - previous);
      previous = offset;
      comparisons.push(ins(CALL, 0, 1));
      return ins(0x55, 0);
    });
  }
  const checks = new Set<Instruction>();
  function call(n: ts.CallExpression) {
    check(!helper);
    const args = n.arguments;
    const fn = builtin(n);
    if (fn === "require") {
      check(args.length === 2 && ts.isStringLiteral(args[1]));
      const msg = args[1].text;
      check(!msg.includes("\0"));
      const def = model.errors.find((e) => e.msg === msg && e.name.startsWith("RequireFailed"));
      check(def && def.code >= 6000 && def.code <= 0x7fffffff);
      if (fusion && proven(args[0])) return;
      for (const edge of ownerPairs(args[0]) ?? stateKeys(args[0]) ?? condition(args[0])) {
        checks.add(edge);
        fail(edge, def.code, `Error ${def.code} ${def.name}: ${msg} (${location(n)})`, true);
      }
      refine(args[0]);
    } else if (fn === "requirePda") {
      check(args.length === 3 && ts.isIdentifier(args[0]) && ts.isIdentifier(args[2]));
      const d = derived.get(args[2].text);
      check(d && JSON.stringify(seedList(args[1])) === JSON.stringify(d.seeds));
      ac.record(ac.named(args[0].text), ownerBias ? 2 : 1);
      if (blend && small && ac.bias === 8) {
        ptr(ownerBias ? 1 : 2, 10, d.out - ownerBias);
        comparisons.push(ins(CALL, 0, 1));
        fail(ins(0x55, 0), 2006, "PDA seeds do not match account");
      } else
        for (let j = 0; j < 32; j += 8) {
          ins(0x79, 2, 1, 0, 8 + j - ac.bias);
          ins(0x79, 3, 10, 0, d.out + j);
          fail(ins(0x5d, 2, 3), 2006, "PDA seeds do not match account");
        }
    } else
      transfer(
        a,
        ac,
        n,
        derived,
        (v) => expr(v, 0),
        cpi,
        dispatch,
        dispatch && !ix.returns && ix.node.body?.statements.at(-1) === n.parent,
        blend && small && ac.bias === 8 ? serializers : undefined,
        fold,
        scale,
      );
  }
  function scoped(stmt: ts.Statement, when?: ts.Expression, truth = true): Map<string, Range> {
    if (cpi) cpi.frame = undefined;
    const outer = { slots, ranges, derived, caps };
    caps = new Set(caps);
    slots = new Map(slots);
    ranges = new Map(ranges);
    derived = new Map(derived);
    if (finance && when) refine(when, truth);
    statement(stmt);
    if (cpi) cpi.frame = undefined;
    const result = ranges;
    ({ slots, ranges, derived, caps } = outer);
    return result;
  }
  // Keep only facts that apply after either predecessor. Block-local
  // names cannot escape. A writable slot can have a different range on
  // every edge, including the implicit else of a one-sided branch.
  function merge(left: Map<string, Range>, right: Map<string, Range>) {
    if (!finance) return;
    const merged = new Map<string, Range>();
    for (const name of slots.keys()) {
      const x = left.get(name),
        y = right.get(name);
      if (x && y) merged.set(name, { lo: x.lo < y.lo ? x.lo : y.lo, hi: x.hi > y.hi ? x.hi : y.hi });
    }
    ranges = merged;
  }
  function success() {
    ins(IMM, 0);
    ins(EXIT);
  }
  // A short write-only epilogue can use each arm's exact local values
  // before the join. Keep the writes after the arm's last checked operation.
  function outputTail(stmts: readonly ts.Statement[]) {
    return (
      stmts.length > 0 &&
      stmts.length <= 8 &&
      stmts.every((s) => {
        if (!ts.isExpressionStatement(s) || !ts.isBinaryExpression(s.expression)) return false;
        const n = s.expression;
        return n.operatorToken.kind === K.EqualsToken && ts.isPropertyAccessExpression(n.left) && ts.isIdentifier(n.right) && slots.has(n.right.text);
      })
    );
  }
  function dispatchTree(selector: ts.Identifier, arms: Arm[], first: boolean, outputs: readonly ts.Statement[] = []) {
    const entry = ranges;
    const exits: Instruction[] = [];
    let joined: Map<string, Range> | undefined;
    // Delay literal initializers until we know which terminal arm ran.
    // Promotion then discards stores the selected arm never reads. Never
    // cross a branch target or a selector that lives on the stack.
    const initializers: Instruction[] = [];
    if (abi && outputs.length && slots.get(selector.text)?.base === 7) {
      const labels = new Set(a.code.map((i) => i.target));
      while (initializers.length < 8 && a.code.length > bodyStart) {
        const i = a.code.at(-1)!;
        if (i.op !== 0x7a || i.dst !== 10 || !privateWords.has(i.off) || labels.has(a.code.length) || labels.has(a.code.length - 1)) break;
        initializers.unshift(a.code.pop()!);
      }
    }
    expr(selector, 0);
    // In a sorted tree only the two outer leaves can receive an
    // out-of-domain selector. Move the original error branches there
    // before any user code. Keep both guards when another path joins.
    let lower: Instruction | undefined, upper: Instruction | undefined;
    if (division && !first && arms.length > 1 && a.code.length >= bodyStart + 5) {
      const start = a.code.length - 5;
      const [x, lo, y, hi, z] = a.code.slice(start);
      if (
        [x, y, z].every((i) => i.op === 0x79 && i.dst === 0 && i.src === 7 && i.off === z.off) &&
        lo.op === 0xa5 &&
        lo.imm === arms[0].lo &&
        hi.op === 0x25 &&
        hi.imm === arms.at(-1)!.hi &&
        checks.has(lo) &&
        checks.has(hi) &&
        lo.dst === 0 &&
        hi.dst === 0 &&
        lo.target === undefined &&
        hi.target === undefined &&
        !a.code.some((i) => i.target !== undefined && i.target > start)
      ) {
        lower = lo;
        upper = hi;
        a.code.length = start + 1;
      }
    }
    // An explicitly preferred interior singleton can be pulled out of
    // the tree. Equality proves the bounds. The two outer arms retain
    // both error guards, and no code is duplicated.
    const hint = pack && outputs.length ? model.constants.get("SBPF_V3_HOT")?.value : undefined;
    const hot = typeof hint === "bigint" ? arms.findIndex((arm) => arm.lo === arm.hi && BigInt(arm.lo) === hint) : -1;
    const balance = pack && ac.rawOffset && outputs.length && lower && upper && hot < 0;
    let leftEnd = 0;
    function emit(lo: number, hi: number) {
      if (hi - lo === 1) {
        const arm = arms[lo];
        if (lower && lo === 0) a.code.push(lower);
        if (upper && hi === arms.length) a.code.push(upper);
        for (const i of initializers) a.code.push({ ...i });
        ranges = new Map(entry);
        ranges.set(selector.text, { lo: BigInt(arm.lo), hi: BigInt(arm.hi) });
        const facts = scoped(arm.body);
        if (outputs.length) {
          ranges = facts;
          for (const output of outputs) statement(output);
          success();
          return;
        }
        if (joined) {
          merge(joined, facts);
          joined = ranges;
        } else joined = facts;
        if (hi !== arms.length) exits.push(ins(JA));
        return;
      }
      // Fill the bottom level from the left so the remaining leaves
      // have one less comparison. Keep earlier profiles byte-identical.
      const width = hi - lo;
      const half = 2 ** (Math.ceil(Math.log2(width)) - 1);
      // Break a three-way tie in source interval order. The first
      // interval takes one test and the other two take two each.
      let mid = settlement && outputs.length && width === 3 ? lo + 1 : abi ? lo + Math.min(half, width - Math.ceil(half / 2)) : (lo + hi) >> 1;
      // Count the lower error as a leaf when the left subtree is
      // full. Split interior ties to the left and keep the right edge
      // short for the upper bound.
      if (balance) {
        if (lo === 0 && width >= 8 && width === half * 2) mid = half - 1;
        else if (lo > 0 && hi <= leftEnd) mid = lo + (width === 3 ? 2 : Math.floor(width / 2));
        if (lo === 0 && hi === arms.length) leftEnd = mid;
      }
      // After pulling out a hot arm, keep the first pair shallow in
      // a full left subtree. Its second arm still pays the lower guard.
      if (tune && small && hot > 0 && lower && lo === 0 && width === 8) mid = 2;
      // In the leftmost pair, a matching first selector proves the lower
      // bound. Only the second leaf needs to reject a value below it.
      if (settlement && lower && lo === 0 && width === 2 && arms.length > 2 && arms[0].lo === arms[0].hi) {
        const next = ins(0x55, 0, 0, arms[0].lo);
        const guard = lower;
        lower = undefined;
        emit(0, 1);
        bind(next);
        a.code.push(guard);
        emit(1, 2);
        return;
      }
      const right = ins(0x25, 0, 0, arms[mid - 1].hi);
      emit(lo, mid);
      bind(right);
      emit(mid, hi);
    }
    if (!first && hot > 0 && hot < arms.length - 1) {
      const rest = ins(0x55, 0, 0, arms[hot].lo);
      emit(hot, hot + 1);
      bind(rest);
      arms = arms.filter((_, i) => i !== hot);
    }
    if (first) {
      const rest = ins(0x55, 0, 0, arms[0].lo);
      emit(0, 1);
      bind(rest);
    }
    emit(first ? 1 : 0, arms.length);
    bind(...exits);
    ranges = joined ?? entry;
  }
  // Match two adjacent floor assignments with the same immutable share
  // and supply. Compute both before writing either local. In particular,
  // neither right-hand side may read the first assignment's destination.
  function pair(first: ts.Statement, second: ts.Statement) {
    function assignment(stmt: ts.Statement) {
      if (!ts.isExpressionStatement(stmt) || !ts.isBinaryExpression(stmt.expression)) return;
      const { left, operatorToken, right } = stmt.expression;
      if (operatorToken.kind !== K.EqualsToken || !ts.isIdentifier(left) || !slots.get(left.text)?.writable) return;
      if (!ts.isCallExpression(right) || builtin(right) !== "mulDiv" || right.arguments.length !== 3) return;
      const [x, y, d] = right.arguments;
      if (!ts.isIdentifier(x) || !ts.isIdentifier(d) || !capped(x, d) || !ranges.get(d.text)?.lo) return;
      return { x, y, d, name: left.text };
    }
    const p = assignment(first),
      q = assignment(second);
    if (!p || !q || p.name === q.name || p.x.text !== q.x.text || p.d.text !== q.d.text || !ts.isIdentifier(p.y) || slots.get(p.y.text)?.writable !== false)
      return false;
    let z = q.y;
    while (ts.isParenthesizedExpression(z)) z = z.expression;
    if (!ts.isBinaryExpression(z) || z.operatorToken.kind !== K.MinusToken || !ts.isIdentifier(z.left) || z.left.text !== p.d.text || !capped(z.right, z.left))
      return false;
    expr(p.x, 1);
    const bound = expr(p.y, 2);
    const supply = expr(p.d, 3);
    expr(z.right, 4);
    math.pair();
    write(slots.get(p.name)!, 0);
    write(slots.get(q.name)!, 1);
    ranges.set(p.name, { lo: 0n, hi: bound.hi });
    ranges.set(q.name, { lo: 0n, hi: supply.hi });
    fractions += 2;
    return true;
  }
  // A guarded sum can express either saturation or wrapping. Match the
  // complete identity on local values so no checked operation is lost.
  function boundedAdd(stmt: ts.IfStatement) {
    function strip(n: ts.Expression) {
      while (ts.isParenthesizedExpression(n)) n = n.expression;
      return n;
    }
    function binary(n: ts.Expression, op: ts.SyntaxKind) {
      const b = strip(n);
      if (ts.isBinaryExpression(b) && b.operatorToken.kind === op) return { left: strip(b.left), right: strip(b.right) };
    }
    function arm(s: ts.Statement) {
      if (ts.isBlock(s) && s.statements.length === 1) s = s.statements[0];
      if (ts.isExpressionStatement(s)) return binary(s.expression, K.EqualsToken);
    }
    const literalIs = (n: ts.Expression, v: bigint) => ts.isBigIntLiteral(n) && unsignedLiteral(n) === v;
    const named = (n: ts.Expression, id: string) => ts.isIdentifier(n) && n.text === id;
    // Keep a repeated quotient in the comparison register. No code can
    // mutate its operands between this comparison and the sole assignment.
    const less = binary(stmt.expression, K.LessThanToken);
    if (less && !stmt.elseStatement && ts.isIdentifier(less.right) && binary(less.left, K.SlashToken)) {
      const set = arm(stmt.thenStatement);
      if (set && ts.isIdentifier(set.left) && slots.get(set.left.text)?.writable && less.left.getText() === set.right.getText()) {
        const pure = (n: ts.Expression): boolean =>
          ts.isParenthesizedExpression(n)
            ? pure(n.expression)
            : ts.isIdentifier(n) ||
              ts.isBigIntLiteral(n) ||
              (ts.isBinaryExpression(n) && n.operatorToken.kind < K.FirstAssignment && pure(n.left) && pure(n.right));
        if (pure(less.left)) {
          expr(less.left, 0);
          expr(less.right, 1);
          const done = ins(0x3d, 0, 1);
          write(place(set.left), 0);
          bind(done);
          ranges.set(set.left.text, anyU64);
          return true;
        }
      }
    }
    const guard = binary(stmt.expression, K.GreaterThanToken);
    if (!guard || !stmt.elseStatement || !ts.isIdentifier(guard.left)) return false;
    const cap = binary(guard.right, K.MinusToken);
    if (!cap || !literalIs(cap.left, MAX) || !ts.isIdentifier(cap.right)) return false;
    const x = guard.left,
      y = cap.right;
    const yes = arm(stmt.thenStatement),
      no = arm(stmt.elseStatement);
    if (!slots.has(x.text) || !slots.has(y.text) || !yes || !no || !ts.isIdentifier(yes.left) || !named(no.left, yes.left.text)) return false;
    const out = slots.get(yes.left.text),
      sum = binary(no.right, K.PlusToken);
    if (!out?.writable || !sum || !named(sum.left, x.text) || !named(sum.right, y.text)) return false;
    const clamp = literalIs(yes.right, MAX);
    if (!clamp) {
      const wrap = binary(yes.right, K.MinusToken);
      const excess = wrap && binary(wrap.left, K.MinusToken);
      const limit = excess && binary(excess.right, K.MinusToken);
      if (!wrap || !literalIs(wrap.right, 1n) || !excess || !named(excess.left, x.text) || !limit || !literalIs(limit.left, MAX) || !named(limit.right, y.text))
        return false;
    }
    // Use the last addend as the destructive operand when the first is also an output.
    expr(pack ? y : x, 0);
    expr(pack ? x : y, 1);
    ins(0x0f, 0, 1);
    if (clamp) {
      const ok = ins(0x3d, 0, 1);
      ins(IMM, 0, 0, -1);
      bind(ok);
    }
    write(out, 0);
    ranges.set(yes.left.text, anyU64);
    return true;
  }
  // An independent guard can run before floor(x*y/d) only when the
  // division cannot fail. With 0 < x <= d its result fits in y's width.
  // Restrict both statements to immutable local reads, including aliases.
  function guardBeforeFloor(s: ts.Statement, next: ts.Statement) {
    if (!ts.isVariableStatement(s) || !(s.declarationList.flags & ts.NodeFlags.Const) || s.declarationList.declarations.length !== 1) return false;
    const { name, initializer: v } = s.declarationList.declarations[0];
    if (!ts.isIdentifier(name) || !v || !ts.isCallExpression(v) || builtin(v) !== "mulDiv" || v.arguments.length !== 3) return false;
    const stable = (n: ts.Expression) => ts.isIdentifier(n) && n.text !== name.text && slots.get(n.text)?.writable === false;
    const [x, , d] = v.arguments;
    if (!v.arguments.every(stable) || !ts.isIdentifier(x) || !ranges.get(x.text)?.lo || !capped(x, d)) return false;
    if (!ts.isExpressionStatement(next) || !ts.isCallExpression(next.expression) || builtin(next.expression) !== "require") return false;
    let condition = next.expression.arguments[0];
    if (!condition) return false;
    while (ts.isParenthesizedExpression(condition)) condition = condition.expression;
    return (
      ts.isBinaryExpression(condition) &&
      stable(condition.left) &&
      stable(condition.right) &&
      [
        K.GreaterThanEqualsToken,
        K.GreaterThanToken,
        K.LessThanEqualsToken,
        K.LessThanToken,
        K.EqualsEqualsEqualsToken,
        K.ExclamationEqualsEqualsToken,
      ].includes(condition.operatorToken.kind)
    );
  }
  // Plain reads of validated integer fields cannot fail or write state.
  // An independent argument check may precede them. Never cross a CPI,
  // a checked expression, a mutable declaration or another condition.
  function beforeReads(list: ts.NodeArray<ts.Statement>, start: number) {
    let end = start;
    while (end < list.length && end - start < 16) {
      const s = list[end];
      if (!ts.isVariableStatement(s) || !(s.declarationList.flags & ts.NodeFlags.Const) || s.declarationList.declarations.length !== 1) break;
      const v = s.declarationList.declarations[0].initializer;
      if (!v || !ts.isPropertyAccessExpression(v) || field(v).kind !== "int") break;
      end++;
    }
    if (end === start || end === list.length) return start;
    const next = list[end];
    if (!ts.isExpressionStatement(next) || !ts.isCallExpression(next.expression) || builtin(next.expression) !== "require") return start;
    const argOnly = (n: ts.Expression): boolean => {
      if (ts.isParenthesizedExpression(n)) return argOnly(n.expression);
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === K.AmpersandAmpersandToken) return argOnly(n.left) && argOnly(n.right);
      return (
        ts.isBinaryExpression(n) &&
        [K.GreaterThanToken, K.GreaterThanEqualsToken, K.LessThanToken, K.LessThanEqualsToken].includes(n.operatorToken.kind) &&
        ts.isIdentifier(n.left) &&
        slots.get(n.left.text)?.base === 7 &&
        ts.isBigIntLiteral(n.right)
      );
    };
    return next.expression.arguments.length === 2 && argOnly(next.expression.arguments[0]) ? end : start;
  }
  function statement(stmt: ts.Statement) {
    if (ts.isBlock(stmt)) {
      for (const offset of initial.get(stmt) ?? []) ins(0x7a, 10, 0, 0, offset);
      for (let index = 0; index < stmt.statements.length; index++) {
        const s = stmt.statements[index];
        if (guard && !raw && !helper && stmt === ix.node.body && ts.isVariableStatement(s)) {
          const end = beforeReads(stmt.statements, index);
          if (end > index) {
            statement(stmt.statements[end]);
            for (; index < end; index++) statement(stmt.statements[index]);
            continue;
          }
        }
        if (trim && !helper && index + 1 < stmt.statements.length && guardBeforeFloor(s, stmt.statements[index + 1])) {
          statement(stmt.statements[++index]);
          statement(s);
          continue;
        }
        if (division && !helper && index + 1 < stmt.statements.length && pair(s, stmt.statements[index + 1])) {
          index++;
          continue;
        }
        if (decode && stmt === ix.node.body && !ix.returns && ts.isIfStatement(s)) {
          const plan = partition(s, ranges, abi);
          if (plan && plan.arms.length <= 16) {
            const tail = stmt.statements.slice(index + 1);
            if (outputTail(tail)) return dispatchTree(plan.selector, plan.arms, plan.first, tail);
          }
        }
        if (ts.isBlock(s)) {
          const inner = scoped(s);
          merge(inner, inner);
        } else statement(s);
      }
    } else if (ts.isIfStatement(stmt)) {
      if (operations && !helper && boundedAdd(stmt)) return;
      const plan = dispatch && partition(stmt, ranges, abi);
      if (plan) return dispatchTree(plan.selector, plan.arms, plan.first);
      const otherwise = condition(stmt.expression);
      const left = scoped(stmt.thenStatement, stmt.expression);
      const end = stmt.elseStatement ? ins(JA) : undefined;
      bind(...otherwise);
      if (stmt.elseStatement && end) {
        const right = scoped(stmt.elseStatement, fusion ? stmt.expression : undefined, false);
        bind(end);
        merge(left, right);
      } else {
        if (fusion) refine(stmt.expression, false);
        merge(left, ranges);
      }
    } else if (ts.isVariableStatement(stmt)) {
      const fixed = !!(stmt.declarationList.flags & ts.NodeFlags.Const);
      for (const d of stmt.declarationList.declarations) {
        check(ts.isIdentifier(d.name) && d.initializer);
        const name = d.name.text,
          v = d.initializer;
        check(!slots.has(name) && !derived.has(name) && !ix.accounts.some((p) => p.name === name) && !ix.imports.has(name));
        if (ts.isCallExpression(v) && builtin(v) === "findProgramAddressBump") {
          check(!helper);
          const id = v.arguments[1];
          check(fixed && v.arguments.length === 2 && ts.isCallExpression(id) && builtin(id) === "programId" && !id.arguments.length);
          check(!raw);
          derived.set(name, findBump(a, ac, v, searches === 1, fold));
        } else {
          check(!d.type || d.type.getText() === "u64");
          const s = { base: 10, offset: temporary(), writable: !fixed };
          let r: Range;
          if (finance && ts.isBigIntLiteral(v) && unsignedLiteral(v) <= 0x7fffffffn) {
            const value = unsignedLiteral(v);
            ins(0x7a, 10, 0, Number(value), s.offset);
            r = { lo: value, hi: value };
          } else {
            r = expr(v, 0);
            write(s, 0);
          }
          slots.set(name, s);
          if (fixed || finance) ranges.set(name, r);
        }
      }
    } else if (ts.isExpressionStatement(stmt)) {
      const n = stmt.expression;
      if (ts.isCallExpression(n)) return call(n);
      check(ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment);
      const s = place(n.left);
      check(s.writable);
      if (dispatch && s.account && n.operatorToken.kind === K.EqualsToken && ts.isIdentifier(n.right)) {
        const value = ranges.get(n.right.text);
        if (value && value.lo === value.hi && value.hi <= 0x7fffffffn) {
          if (s.base !== 6) ac.record(s.account, s.base);
          ins(0x7a, s.base, 0, Number(value.lo), s.offset);
          return;
        }
      }
      if (finance && n.operatorToken.kind === K.EqualsToken && ts.isBigIntLiteral(n.right) && unsignedLiteral(n.right) <= 0x7fffffffn) {
        const v = unsignedLiteral(n.right);
        if (s.account && s.base !== 6) ac.record(s.account, s.base);
        ins(0x7a, s.base, 0, Number(v), s.offset);
        if (ts.isIdentifier(n.left)) ranges.set(n.left.text, { lo: v, hi: v });
        return;
      }
      let result: Range;
      if (n.operatorToken.kind === K.EqualsToken) result = expr(n.right, 0);
      else {
        read(s, 0);
        result = arithmetic(n, 0, ts.isIdentifier(n.left) ? (ranges.get(n.left.text) ?? anyU64) : anyU64);
      }
      write(s, 0);
      if (finance && ts.isIdentifier(n.left)) ranges.set(n.left.text, result);
    } else if (ts.isReturnStatement(stmt)) {
      check(!helper);
      check(!!stmt.expression === !!ix.returns);
      if (stmt.expression) {
        expr(stmt.expression, 0);
        const out = reserve();
        ins(0x7b, 10, 0, 0, out);
        ptr(1, 10, out);
        ins(IMM, 2, 0, 8);
        ins(CALL, 0, 0, 0xa226d3eb | 0);
      }
      success();
    } else throw new Unsupported();
  }
  statement(ix.node.body);
  if (ix.returns) fail(ins(JA), 5114, ix.name + " ended without returning a value");
  else success();
  if (division) reuseCheckedInputs(a.code, bodyStart);
  if (finance) reuseArguments(a.code, bodyStart, dispatch ? ac.table : undefined);
  if (ac.rawOffset) {
    // Fold the two symbolic base registers before allocating scratch
    // registers, while r6 and r7 refer only to the raw loader record.
    for (const i of a.code) {
      if ((i.op === 0x79 || i.op === 0x71) && i.src === 7) {
        i.src = 6;
        i.off += ac.rawOffset;
      } else if (((i.op === 0x79 || i.op === 0x71) && i.src === 6) || ((i.op === 0x7a || i.op === 0x7b) && i.dst === 6)) i.off += 8;
    }
  }
  if (fusion) promote(a.code, bodyStart, privateWords, pack, !!ac.rawOffset);
  if (operations) {
    const start = optimizeOperations(a.code, bodyStart, ac.rawOffset, pack);
    // Revisit private spills after coalescing and moving the input copy.
    if (trim && raw && start !== undefined) promote(a.code, start, privateWords, true, !!ac.rawOffset);
  }
  if (tune && ac.rawOffset) reuseSum(a.code, bodyStart);
  if (settlement && !raw) optimizeSettlement(a.code, bodyStart);
  if (fold) simplifyGuards(a.code, bodyStart);
  if (entry && ac.rawOffset) {
    preserveEntryZero(a.code);
  }
  for (const emit of serializers) emit();
  if (mintComparisons.length) {
    // Share the two key-to-mint adjustments across comparisons.
    bind(...mintComparisons);
    ptr(1, 1, 88 - ac.bias - ownerBias);
    ptr(2, 2, 88 - ac.bias);
  }
  if (comparisons.length || mintComparisons.length || mintSuffix.length || pairedOwners.length) {
    bind(...comparisons);
    const mismatch: Instruction[] = [];
    let secondOwner = 0;
    for (let j = 0; j < 32; j += 8) {
      if (j === 8) bind(...mintSuffix);
      if (blend && j === 24) {
        // Only zero means equal. A wrapping subtraction leaves that
        // predicate in the return register without a fourth branch.
        ins(0x79, 0, 1, 0, j + ownerBias);
        ins(0x79, 4, 2, 0, j);
        ins(0x1f, 0, 4);
      } else {
        if (j === (scale ? 16 : 0) && pairedOwners.length) {
          ins(0x79, 4, 2, 0, j);
          secondOwner = a.code.length;
          ins(0x79, 3, 1, 0, j + ownerBias);
        } else {
          ins(0x79, 3, 1, 0, j + ownerBias);
          ins(0x79, 4, 2, 0, j);
        }
        mismatch.push(ins(0x5d, 3, 4));
      }
    }
    if (!blend) ins(IMM, 0);
    ins(EXIT);
    if (pairedOwners.length) {
      // Use the same key load for both owners, then finish with the
      // shared comparator. A mismatch still returns through the same exit.
      bind(...pairedOwners);
      for (const j of scale ? [24, 0, 8, 16] : [8, 16, 24, 0]) {
        ins(0x79, 4, 2, 0, j);
        ins(0x79, 0, 3, 0, j + ownerBias);
        if (j === (scale ? 16 : 0)) ins(0x1d, 0, 4).target = secondOwner;
        else {
          mismatch.push(ins(0x5d, 0, 4));
          if (scale && j < 16) {
            ins(0x79, 0, 1, 0, j + ownerBias);
            mismatch.push(ins(0x5d, 0, 4));
          }
        }
      }
    }
    bind(...mismatch);
    ins(IMM, 0, 0, 1);
    ins(EXIT);
  }
  math.finish();
  ac.finish();
  const binary = a.finish(trim, small || (blend && !!ac.rawOffset), blend && !!ac.rawOffset);
  if (binary) return { binary, values, fractions, entry, textOnly: settlement && !a.hasConstants() };
}

// A chain of input checks often reloads the same argument at every
// comparison. r7 points at immutable instruction data throughout the body.
// Only remove a load when all incoming paths agree on the value in r0.
// Do this before binding error blocks and emitting arithmetic subroutines.
function reuseArguments(code: Instruction[], start: number, table?: number) {
  const next = new Map<number, number>(),
    drop = new Set<number>();
  const unknown = -1;
  // The loader's table of record pointers is immutable. Cache just the
  // addresses along fallthrough edges. Data, balances and lengths stay live.
  const pointers = new Map<number, number>();
  const labels = table === undefined ? undefined : new Set(code.map((i) => i.target));
  function edge(p: number, offset: number) {
    if (next.has(p) && next.get(p) !== offset) offset = unknown;
    next.set(p, offset);
  }
  for (let p = start; p < code.length; p++) {
    const target = code[p].target;
    if (target !== undefined && target <= p) edge(target, unknown);
  }
  for (let p = start; p < code.length; p++) {
    const i = code[p];
    let known = next.get(p) ?? unknown;
    if (table !== undefined) {
      if (labels?.has(p) || i.op === CALL || i.op === EXIT || i.op === JA) pointers.clear();
      if (i.op === 0x79 && i.src === 10 && i.off >= table && i.off < 0) {
        if (pointers.get(i.dst) === i.off) drop.add(p);
        pointers.set(i.dst, i.off);
      } else if (writes(i.op)) pointers.delete(i.dst);
    }
    if (i.op === 0x79 && i.dst === 0 && i.src === 7) {
      if (known === i.off) drop.add(p);
      known = i.off;
    } else if (i.op === CALL || (writes(i.op) && (i.dst === 0 || i.dst === 7))) known = unknown;
    if (i.target !== undefined && i.target > p) edge(i.target, known);
    if (i.op !== JA && i.op !== EXIT) edge(p + 1, known);
  }
  const position = new Map<number, number>();
  let length = start;
  for (let p = start; p < code.length; p++) {
    position.set(p, length);
    if (!drop.has(p)) code[length++] = code[p];
  }
  position.set(code.length, length);
  code.length = length;
  for (const i of code) if (i.target !== undefined && i.target >= start) i.target = position.get(i.target)!;
}
// Keep immutable inputs in the registers used by an immediately following
// arithmetic call. Only cross simple checks whose sole exit is an unbound
// error edge. Joins, stores and all other instructions stop the scan.
function reuseCheckedInputs(code: Instruction[], start: number) {
  const labels = new Set(code.map((i) => i.target));
  const load = (i: Instruction) => i.op === 0x79 && i.src === 7;
  for (let end = start + 4; end < code.length; end++) {
    if (code[end].op !== CALL || code[end].src !== 1 || labels.has(end)) continue;
    const args = new Map<number, number>();
    let p = end;
    if (code[p - 1].op === IMM && code[p - 1].dst === 4) p--;
    while (p > start && load(code[p - 1]) && code[p - 1].dst >= 1 && code[p - 1].dst <= 4) {
      p--;
      args.set(code[p].off, code[p].dst);
    }
    if (args.size !== 3 && args.size !== 4) continue;
    if (end - p !== args.size + (code[end - 1].op === IMM ? 1 : 0) || new Set(args.values()).size !== args.size) continue;
    if (![1, 2, 3].every((reg) => [...args.values()].includes(reg))) continue;
    let first = p;
    while (first >= start + 2) {
      const jump = code[first - 1];
      if (jump.target !== undefined || jump.dst !== 0 || ![0xb5, 0xa5, 0x15, 0x55, 0x2d, 0x3d, 0xad, 0xbd].includes(jump.op)) break;
      const right = (jump.op & 8) !== 0;
      const i = first - (right ? 3 : 2);
      if (i < start || !load(code[i]) || code[i].dst !== 0 || !args.has(code[i].off)) break;
      if (right && (!load(code[i + 1]) || code[i + 1].dst !== 1 || jump.src !== 1 || !args.has(code[i + 1].off))) break;
      first = i;
    }
    if (first === p || code.slice(first + 1, end).some((_, i) => labels.has(first + 1 + i))) continue;
    const offsets = code.slice(first, p).map((i) => i.off);
    const seen = new Set<number>();
    for (let i = first; i < end; i++) {
      const current = code[i];
      if (load(current)) {
        if (seen.has(current.off)) Object.assign(current, { op: MOV, src: 0, dst: 0, off: 0 });
        else {
          seen.add(current.off);
          current.dst = args.get(current.off)!;
        }
      } else if (i < p) {
        const right = (current.op & 8) !== 0;
        current.dst = args.get(offsets[i - first - (right ? 2 : 1)])!;
        if (right) current.src = args.get(offsets[i - first - 1])!;
      }
    }
  }
}
