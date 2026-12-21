import ts from "typescript";

export interface Arm {
  lo: number;
  hi: number;
  body: ts.Statement;
}

// Partition a small, proven u64 range by the first matching branch. Only
// read a local and literal here. Calls, fields and arithmetic stay in source
// order so changing the tree cannot change an error or an account read.
export function partition(root: ts.IfStatement, bounds: Map<string, { lo: bigint; hi: bigint }>, balanced = false) {
  let node: ts.Statement = root;
  const tests: { op: ts.SyntaxKind; value: bigint; body: ts.Statement }[] = [];
  let selector: ts.Identifier | undefined;
  const K = ts.SyntaxKind;
  while (ts.isIfStatement(node)) {
    let cond = node.expression;
    while (ts.isParenthesizedExpression(cond)) cond = cond.expression;
    if (!node.elseStatement || !ts.isBinaryExpression(cond) || !ts.isIdentifier(cond.left) || !ts.isBigIntLiteral(cond.right)) break;
    const op = cond.operatorToken.kind;
    if (op !== K.EqualsEqualsEqualsToken && op !== K.LessThanEqualsToken && op !== K.LessThanToken) break;
    if (selector && cond.left.text !== selector.text) break;
    selector = cond.left;
    const value = BigInt(cond.right.text.slice(0, -1).replaceAll("_", ""));
    if (value > 0x7fffffffn || tests.length >= 64) return;
    tests.push({ op, value, body: node.thenStatement });
    node = node.elseStatement;
    if (ts.isBlock(node) && node.statements.length === 1 && ts.isIfStatement(node.statements[0])) node = node.statements[0];
  }
  if (!selector || tests.length < 5) return;
  const range = bounds.get(selector.text);
  if (!range || range.hi > 0x7fffffffn || range.hi - range.lo >= 64n) return;
  const arms: Arm[] = [];
  for (let x = range.lo; x <= range.hi; x++) {
    const body = tests.find((t) => (t.op === K.EqualsEqualsEqualsToken ? x === t.value : t.op === K.LessThanToken ? x < t.value : x <= t.value))?.body ?? node;
    const prev = arms.at(-1);
    if (prev?.body === body) prev.hi = Number(x);
    else arms.push({ lo: Number(x), hi: Number(x), body });
  }
  // Avoid duplicating code for holes or dropping unvisited source arms.
  if (arms.length !== tests.length + 1 || new Set(arms.map((a) => a.body)).size !== arms.length) return;
  // Retain the first explicit equality as the short path for callers
  // that deliberately put a frequent operation at the head of the chain.
  // The ABI profile minimizes mean depth for equally likely arms.
  const hot = !balanced && tests[0].op === K.EqualsEqualsEqualsToken ? arms.find((a) => a.body === tests[0].body) : undefined;
  if (hot) arms.splice(0, arms.length, hot, ...arms.filter((a) => a !== hot));
  return { selector, arms, first: !!hot };
}
