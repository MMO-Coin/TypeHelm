import ts from "typescript";
import type { ProgramModel, AccountParam } from "../model.js";
import { assembler, check, Unsupported } from "./assembler.js";
import { accounts } from "./accounts.js";
import { findBump, seedList, transfer, location, type Derived } from "./invoke.js";
import { CALL, EXIT, IMM, JA, type Instruction } from "./isa.js";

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
  const ix = model.instructions[0];
  check(model.instructions.length === 1 && !ix.fallback && ix.node.body && !model.helpers.size && !model.generics.size);
  check(!ix.returns || (ix.returns.kind === "int" && ix.returns.name === "u64" && !ix.returns.f64));
  const a = assembler(model.constants.get("COMPACT_ERRORS")?.value === true);
  const { ins, bind, reserve, literal, fail, ptr } = a;
  const ac = accounts(a, model);
  let values = 0,
    fractions = 0;
  let slots = new Map<string, Place>(),
    derived = new Map<string, Derived>();
  let ranges = new Map<string, Range>();
  check(ix.minArgsSize === ix.args.length * 8 && ix.minArgsSize <= 32000);
  for (const [i, arg] of ix.args.entries()) {
    check(arg.type.kind === "int" && arg.type.name === "u64" && !arg.type.f64);
    slots.set(arg.name, { base: 7, offset: ix.discriminator.length + i * 8, writable: false });
  }
  function field(node: ts.Expression) {
    check(ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression));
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
    return { account: f.p, base: 9, offset: f.offset, writable: f.offset >= 96 && f.p.kind.kind === "account" && f.p.kind.mut };
  }
  function read(s: Place, reg: number) {
    if (s.account) ac.record(s.account, s.base);
    ins(0x79, reg, s.base, 0, s.offset);
  }
  function write(s: Place, reg: number) {
    if (s.account) ac.record(s.account, s.base);
    ins(0x7b, s.base, reg, 0, s.offset);
  }
  // Only immutable local snapshots and arguments carry facts from require.
  // A store or CPI may change the account backing the original expression.
  function refine(n: ts.Expression) {
    if (!ts.isBinaryExpression(n)) return;
    const op = n.operatorToken.kind;
    if (op === K.AmpersandAmpersandToken) {
      refine(n.left);
      refine(n.right);
      return;
    }
    if (!ts.isIdentifier(n.left) || !ts.isBigIntLiteral(n.right)) return;
    const name = n.left.text;
    if (slots.get(name)?.writable !== false) return;
    const old = ranges.get(name) ?? anyU64,
      b = unsignedLiteral(n.right);
    let { lo, hi } = old;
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
  function arithmetic(n: ts.BinaryExpression, r: number, x: Range): Range {
    const y = expr(n.right, r + 1),
      op = n.operatorToken.kind;
    const overflow = (b: Instruction) => fail(b, 5100, "arithmetic overflow (" + location(n, true) + ")");
    if (op === K.PlusToken || op === K.PlusEqualsToken) {
      ins(0x0f, r, r + 1);
      if (x.hi + y.hi > MAX) overflow(ins(0xad, r, r + 1));
      return { lo: x.lo + y.lo, hi: x.hi + y.hi > MAX ? MAX : x.hi + y.hi };
    }
    if (op === K.MinusToken || op === K.MinusEqualsToken) {
      if (x.lo < y.hi) overflow(ins(0xad, r, r + 1));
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
    return ts.isIdentifier(n.expression) ? ix.imports.get(n.expression.text) : undefined;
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
      return arithmetic(n, r, expr(n.left, r));
    }
    if (ts.isCallExpression(n)) {
      const fn = builtin(n);
      check((fn === "mulDiv" || fn === "mulDivCeil") && n.arguments.length === 3);
      const rate = unsignedLiteral(n.arguments[1]),
        scale = unsignedLiteral(n.arguments[2]);
      check(scale > 0n && rate <= scale && scale <= 0x7fffffffn);
      expr(n.arguments[0], r);
      fractions++;
      a.fraction(r, 5, Number(rate), Number(scale), fn === "mulDivCeil");
      return anyU64;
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
      ins(0x71, 2, 1, 0, f.offset);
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
    if (ts.isPropertyAccessExpression(n.left) && field(n.left).kind === "pubkey") {
      const x = field(n.left),
        y = field(n.right);
      check(y.kind === "pubkey" && (branch === 0x1d || branch === 0x5d));
      ac.record(x.p, 1);
      ac.record(y.p, 2);
      const different: Instruction[] = [];
      for (let j = 0; j < 32; j += 8) {
        ins(0x79, 3, 1, 0, x.offset + j);
        ins(0x79, 4, 2, 0, y.offset + j);
        different.push(ins(0x5d, 3, 4));
      }
      if (branch === 0x5d) return different;
      const equal = ins(JA);
      bind(...different);
      return [equal];
    }
    expr(n.left, 0);
    expr(n.right, 1);
    return [ins(branch, 0, 1)];
  }
  function call(n: ts.CallExpression) {
    const args = n.arguments;
    const fn = builtin(n);
    if (fn === "require") {
      check(args.length === 2 && ts.isStringLiteral(args[1]));
      const msg = args[1].text;
      check(!msg.includes("\0"));
      const def = model.errors.find((e) => e.msg === msg && e.name.startsWith("RequireFailed"));
      check(def && def.code >= 6000 && def.code <= 0x7fffffff);
      for (const edge of condition(args[0])) fail(edge, def.code, `Error ${def.code} ${def.name}: ${msg} (${location(n)})`, true);
      refine(args[0]);
    } else if (fn === "requirePda") {
      check(args.length === 3 && ts.isIdentifier(args[0]) && ts.isIdentifier(args[2]));
      const d = derived.get(args[2].text);
      check(d && JSON.stringify(seedList(args[1])) === JSON.stringify(d.seeds));
      ac.record(ac.named(args[0].text), 1);
      for (let j = 0; j < 32; j += 8) {
        ins(0x79, 2, 1, 0, 8 + j);
        ins(0x79, 3, 10, 0, d.out + j);
        fail(ins(0x5d, 2, 3), 2006, "PDA seeds do not match account");
      }
    } else transfer(a, ac, n, derived, (v) => expr(v, 0));
  }
  function scoped(stmt: ts.Statement) {
    const outer = { slots, ranges, derived };
    slots = new Map(slots);
    ranges = new Map(ranges);
    derived = new Map(derived);
    statement(stmt);
    ({ slots, ranges, derived } = outer);
  }
  function success() {
    ins(IMM, 0);
    ins(EXIT);
  }
  function statement(stmt: ts.Statement) {
    if (ts.isBlock(stmt)) {
      for (const s of stmt.statements) {
        if (ts.isBlock(s)) scoped(s);
        else statement(s);
      }
    } else if (ts.isIfStatement(stmt)) {
      const otherwise = condition(stmt.expression);
      scoped(stmt.thenStatement);
      const end = stmt.elseStatement ? ins(JA) : undefined;
      bind(...otherwise);
      if (stmt.elseStatement && end) {
        scoped(stmt.elseStatement);
        bind(end);
      }
    } else if (ts.isVariableStatement(stmt)) {
      const fixed = !!(stmt.declarationList.flags & ts.NodeFlags.Const);
      for (const d of stmt.declarationList.declarations) {
        check(ts.isIdentifier(d.name) && d.initializer);
        const name = d.name.text,
          v = d.initializer;
        check(!slots.has(name) && !derived.has(name) && !ix.accounts.some((p) => p.name === name) && !ix.imports.has(name));
        if (ts.isCallExpression(v) && builtin(v) === "findProgramAddressBump") {
          const id = v.arguments[1];
          check(fixed && v.arguments.length === 2 && ts.isCallExpression(id) && builtin(id) === "programId" && !id.arguments.length);
          derived.set(name, findBump(a, ac, v));
        } else {
          check(!d.type || d.type.getText() === "u64");
          const r = expr(v, 0);
          const s = { base: 10, offset: reserve(), writable: !fixed };
          write(s, 0);
          slots.set(name, s);
          if (fixed) ranges.set(name, r);
        }
      }
    } else if (ts.isExpressionStatement(stmt)) {
      const n = stmt.expression;
      if (ts.isCallExpression(n)) return call(n);
      check(ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment);
      const s = place(n.left);
      check(s.writable);
      if (n.operatorToken.kind === K.EqualsToken) expr(n.right, 0);
      else {
        read(s, 0);
        arithmetic(n, 0, anyU64);
      }
      write(s, 0);
    } else if (ts.isReturnStatement(stmt)) {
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
  const binary = a.finish();
  if (binary) return { binary, values, fractions };
}
