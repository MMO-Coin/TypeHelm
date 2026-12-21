import ts from "typescript";
import type { Helper } from "../model.js";

const K = ts.SyntaxKind;
const named = (e: ts.Node, name: string) => ts.isIdentifier(e) && e.text === name;
const value = (e: ts.Node) => (ts.isBigIntLiteral(e) ? BigInt(e.text.slice(0, -1).replaceAll("_", "")) : undefined);
function assignment(s: ts.Statement, name: string) {
  if (ts.isBlock(s) && s.statements.length === 1) s = s.statements[0];
  if (!ts.isExpressionStatement(s)) return;
  const e = s.expression;
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === K.EqualsToken && named(e.left, name)) return e.right;
}

// Recognize a complete sequence of unrolled exponent bits. Keep the exact
// order of the floor operations. A partial sequence, a changed operand or
// a different rounding mode must use the ordinary helper lowering.
export function powerShape(h: Helper) {
  const s = h.statements,
    rounds = (s.length - 4) / 3;
  if (h.params.length !== 2 || !Number.isInteger(rounds) || rounds < 3 || rounds > 64) return;
  const locals: string[] = [],
    init: ts.Expression[] = [];
  for (const stmt of s.slice(0, 3)) {
    if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Let) || stmt.declarationList.declarations.length !== 1) return;
    const d = stmt.declarationList.declarations[0];
    if (!ts.isIdentifier(d.name) || !d.initializer || (d.type && d.type.getText() !== "u64")) return;
    locals.push(d.name.text);
    init.push(d.initializer);
  }
  const [acc, base, exp] = locals;
  const names = [...locals, ...h.params.map((p) => p.name)];
  if (new Set(names).size !== 5 || names.some((name) => h.imports.has(name))) return;
  const scale = value(init[0]);
  if (!scale || !named(init[1], h.params[0].name) || !named(init[2], h.params[1].name)) return;
  let unit = 10n;
  while (unit * unit < scale) unit *= 10n;
  if (unit * unit !== scale || unit > 1000000000n) return;
  const ret = s.at(-1)!;
  if (!ts.isReturnStatement(ret) || !ret.expression || !named(ret.expression, acc)) return;
  function step(stmt: ts.Statement, dest: string, odd: boolean) {
    if (!ts.isIfStatement(stmt) || stmt.elseStatement || !ts.isBinaryExpression(stmt.expression)) return false;
    const test = stmt.expression;
    if (odd) {
      const bit = test.left;
      if (
        test.operatorToken.kind !== K.EqualsEqualsEqualsToken ||
        value(test.right) !== 1n ||
        !ts.isBinaryExpression(bit) ||
        !named(bit.left, exp) ||
        bit.operatorToken.kind !== K.PercentToken ||
        value(bit.right) !== 2n
      )
        return false;
    } else if (!named(test.left, exp) || test.operatorToken.kind !== K.GreaterThanToken || value(test.right) !== 0n) return false;
    const call = assignment(stmt.thenStatement, dest);
    return (
      call &&
      ts.isCallExpression(call) &&
      ts.isIdentifier(call.expression) &&
      h.imports.get(call.expression.text) === "mulDiv" &&
      call.arguments.length === 3 &&
      named(call.arguments[0], dest) &&
      named(call.arguments[1], base) &&
      value(call.arguments[2]) === scale
    );
  }
  for (let i = 3; i < s.length - 1; i += 3) {
    const shift = assignment(s[i + 1], exp);
    if (
      !step(s[i], acc, true) ||
      !shift ||
      !ts.isBinaryExpression(shift) ||
      shift.operatorToken.kind !== K.SlashToken ||
      !named(shift.left, exp) ||
      value(shift.right) !== 2n ||
      !step(s[i + 2], base, false)
    )
      return;
  }
  return { unit: Number(unit), scale, limit: 1n << BigInt(rounds) };
}
