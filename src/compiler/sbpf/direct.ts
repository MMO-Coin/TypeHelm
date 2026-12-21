import ts from "typescript";
import type { ProgramModel } from "../model.js";
import { accountLimit } from "../emit/shared.js";
import { CALL, EXIT, IMM, MOV, WIDE, type Instruction } from "./isa.js";
import { executable } from "./executable.js";

type Op = "add" | "sub" | "mul" | "div" | "mod";
type Value =
  | { kind: "literal"; value: bigint }
  | { kind: "arg"; offset: number }
  | { kind: Op; left: number; right: number }
  | { kind: "fraction"; amount: number; rate: number; scale: number; ceil: boolean };
const K = ts.SyntaxKind;
const operators = new Map<ts.SyntaxKind, Op>([
  [K.PlusToken, "add"],
  [K.MinusToken, "sub"],
  [K.AsteriskToken, "mul"],
  [K.SlashToken, "div"],
  [K.PercentToken, "mod"],
]);
const MAX = (1n << 64n) - 1n;

// Lower the checked model after normal front-end validation. Each value is
// defined once, in source evaluation order, even if its result is unused.
function lower(model: ProgramModel) {
  const ix = model.instructions[0];
  if (model.instructions.length !== 1 || !ix || ix.fallback || !ix.node.body || model.helpers.size || model.generics.size) return;
  if (ix.returns?.kind !== "int" || ix.returns.name !== "u64" || ix.returns.f64 || ![1, 2, 4, 8].includes(ix.discriminator.length)) return;
  const signer = ix.accounts[0];
  if (
    ix.accounts.length > 1 ||
    (signer &&
      (signer.kind.kind !== "signer" ||
        signer.kind.mut ||
        signer.optional ||
        signer.group ||
        signer.constraints.hasOne.length ||
        Object.keys(signer.constraints).some((k) => k !== "hasOne")))
  )
    return;
  for (const key of model.constants.keys())
    if (!["SBPF_V3_DIRECT", "SBPF_V3_NATIVE", "SBPF_V3_MATH", "SBPF_V3_FAST", "OPTIMIZE_CU", "COMPACT_ERRORS", "MAX_ACCOUNTS"].includes(key)) return;
  const args = new Map<string, number>(),
    locals = new Map<string, number>();
  const values: Value[] = [];
  for (const [index, arg] of ix.args.entries()) {
    if (arg.type.kind !== "int" || arg.type.name !== "u64" || arg.type.f64) return;
    args.set(arg.name, ix.discriminator.length + index * 8);
  }
  if (ix.minArgsSize !== ix.args.length * 8 || ix.minArgsSize > 32000) return;
  function emit(v: Value) {
    return values.push(v) - 1;
  }
  function expr(node: ts.Expression): number | undefined {
    if (ts.isParenthesizedExpression(node)) return expr(node.expression);
    if (ts.isIdentifier(node)) {
      const offset = args.get(node.text);
      return offset === undefined ? locals.get(node.text) : emit({ kind: "arg", offset });
    }
    if (ts.isBigIntLiteral(node)) {
      const value = BigInt(node.text.slice(0, -1).replaceAll("_", ""));
      if (value <= MAX) return emit({ kind: "literal", value });
    }
    if (ts.isBinaryExpression(node)) {
      const kind = operators.get(node.operatorToken.kind);
      if (!kind) return;
      const left = expr(node.left),
        right = expr(node.right);
      if (left !== undefined && right !== undefined) return emit({ kind, left, right });
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length === 3) {
      const name = ix.imports.get(node.expression.text);
      if (name !== "mulDiv" && name !== "mulDivCeil") return;
      const [amount, rate, scale] = node.arguments;
      if (!ts.isBigIntLiteral(rate) || !ts.isBigIntLiteral(scale)) return;
      const b = BigInt(rate.text.slice(0, -1).replaceAll("_", "")),
        c = BigInt(scale.text.slice(0, -1).replaceAll("_", ""));
      if (!c || b > c || c > 0x7fffffffn) return;
      const a = expr(amount);
      if (a !== undefined) return emit({ kind: "fraction", amount: a, rate: Number(b), scale: Number(c), ceil: name === "mulDivCeil" });
    }
    return;
  }
  const body = ix.node.body.statements;
  for (const stmt of body) {
    if (ts.isVariableStatement(stmt) && stmt.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of stmt.declarationList.declarations) {
        if (!d.initializer || !ts.isIdentifier(d.name) || (d.type && d.type.getText() !== "u64")) return;
        const id = expr(d.initializer);
        if (id === undefined || locals.has(d.name.text) || args.has(d.name.text)) return;
        locals.set(d.name.text, id);
      }
    } else if (ts.isReturnStatement(stmt) && stmt === body.at(-1) && stmt.expression) {
      const result = expr(stmt.expression);
      if (result !== undefined && values.length <= 512) return { ix, values, result };
      return;
    } else return;
  }
}

export function directV3(model: ProgramModel) {
  const ir = lower(model);
  if (!ir) return;
  const { ix, values, result } = ir;
  const code: Instruction[] = [];
  const ins = (op: number, dst = 0, src = 0, imm = 0, off = 0) => {
    const i: Instruction = { op, dst, src, imm, off };
    code.push(i);
    return i;
  };
  function literal(reg: number, n: bigint) {
    const low = Number(BigInt.asIntN(32, n));
    if (n <= 0x7fffffffn) ins(IMM, reg, 0, low);
    else ins(WIDE, reg, 0, low).high = Number(BigInt.asIntN(32, n >> 32n));
  }
  const errors = new Map<number, { message: string; branches: Instruction[] }>();
  function fail(branch: Instruction, status: number, message: string) {
    let block = errors.get(status);
    if (!block) errors.set(status, (block = { message, branches: [] }));
    block.branches.push(branch);
  }
  const limit = accountLimit(model);
  const length = ix.discriminator.length;
  // Walk the loader's variable-length records, including duplicate markers.
  // r6 keeps the first record and r7 advances to the instruction bytes.
  ins(0x79, 2, 1);
  fail(ins(0x25, 2, 0, limit), 5113, `at most ${limit} accounts per instruction`);
  ins(MOV, 7, 1);
  ins(0x07, 7, 0, 8);
  if (ix.accounts.length) ins(MOV, 6, 7);
  const empty = ins(0x15, 2);
  const loop = code.length;
  ins(0x71, 3, 7);
  const duplicate = ins(0x55, 3, 0, 255);
  ins(0x79, 3, 7, 0, 80);
  ins(0x07, 3, 0, 88 + 10240 + 7);
  ins(0x57, 3, 0, -8);
  ins(0x0f, 7, 3);
  duplicate.target = code.length;
  ins(0x07, 7, 0, 8);
  ins(0x07, 2, 0, -1);
  ins(0x55, 2).target = loop;
  empty.target = code.length;
  ins(0x79, 2, 7);
  ins(0x07, 7, 0, 8);
  fail(ins(0xa5, 2, 0, length), 100, "instruction data too short");
  const tag = ix.discriminator.reduceRight((v, b) => (v << 8n) | BigInt(b), 0n);
  ins(length === 1 ? 0x71 : length === 2 ? 0x69 : length === 4 ? 0x61 : 0x79, 3, 7);
  literal(4, tag);
  fail(ins(0x5d, 3, 4), 101, "unknown instruction");
  if (ix.accounts.length) {
    ins(0x79, 3, 1);
    fail(ins(0x15, 3), 3005, "not enough accounts");
    ins(0x71, 3, 6, 0, 1);
    fail(ins(0x15, 3), 3010, "account must sign");
  }
  if (ix.minArgsSize) fail(ins(0xa5, 2, 0, length + ix.minArgsSize), 102, "instruction data too short");

  // r8 is a scratch register. Reuse a dying left operand. If the
  // expression needs more registers, fall back before writing any output.
  const last = values.map((_, p) => p);
  for (const [p, v] of values.entries()) {
    if ("left" in v) last[v.left] = last[v.right] = p;
    if ("amount" in v) last[v.amount] = p;
  }
  last[result] = values.length;
  const regs: number[] = [],
    until = Array<number>(6).fill(-1);
  const overflow = (branch: Instruction) => fail(branch, 5100, "arithmetic overflow");
  for (const [p, v] of values.entries()) {
    const left = "left" in v ? v.left : "amount" in v ? v.amount : undefined;
    const dst = left !== undefined && last[left] === p ? regs[left] : until.findIndex((end) => end < p);
    if (dst < 0) return;
    regs.push(dst);
    until[dst] = last[p];
    if (left !== undefined && dst !== regs[left]) ins(MOV, dst, regs[left]);
    if (v.kind === "arg") ins(0x79, dst, 7, 0, v.offset);
    else if (v.kind === "literal") literal(dst, v.value);
    else if (v.kind === "fraction") {
      // floor(a/c)*b + floor(((a%c)*b + bias)/c). b <= c bounds both products.
      ins(MOV, 8, dst);
      ins(0x97, 8, 0, v.scale);
      ins(0x27, 8, 0, v.rate);
      if (v.ceil) ins(0x07, 8, 0, v.scale - 1);
      ins(0x37, 8, 0, v.scale);
      ins(0x37, dst, 0, v.scale);
      ins(0x27, dst, 0, v.rate);
      ins(0x0f, dst, 8);
    } else {
      const right = regs[v.right];
      if (v.kind === "add") {
        ins(MOV, 8, dst);
        ins(0x0f, dst, right);
        overflow(ins(0xad, dst, 8));
      } else if (v.kind === "sub") {
        overflow(ins(0xad, dst, right));
        ins(0x1f, dst, right);
      } else if (v.kind === "mul") {
        const zero = ins(0x15, right);
        ins(IMM, 8, 0, -1);
        ins(0x3f, 8, right);
        overflow(ins(0x2d, dst, 8));
        zero.target = code.length;
        ins(0x2f, dst, right);
      } else {
        fail(ins(0x15, right), 5101, "division by zero");
        ins(v.kind === "div" ? 0x3f : 0x9f, dst, right);
      }
    }
  }
  ins(0x7b, 10, regs[result], 0, -8);
  ins(MOV, 1, 10);
  ins(0x07, 1, 0, -8);
  ins(IMM, 2, 0, 8);
  ins(CALL, 0, 0, 0xa226d3eb | 0); // sol_set_return_data
  ins(IMM, 0);
  ins(EXIT);
  let data = Buffer.alloc(8);
  for (const [status, { message, branches }] of errors) {
    for (const branch of branches) branch.target = code.length;
    if (model.constants.get("COMPACT_ERRORS")?.value !== true) {
      const text = Buffer.from("TypeSOL: " + message);
      ins(IMM, 1, 0, data.length);
      ins(IMM, 2, 0, text.length);
      ins(CALL, 0, 0, 0x207559bd); // sol_log_
      data = Buffer.concat([data, text]);
    }
    ins(IMM, 0, 0, status);
    ins(EXIT);
  }
  const binary = executable(code, data);
  if (binary) return { binary, values: values.length, fractions: values.filter((v) => v.kind === "fraction").length };
}
