"use strict";
const ts = require("./dist/typescript.js");
const parse = (text) => ts.createSourceFile("source.ts", text, ts.ScriptTarget.Latest, true);

function catalog(text) {
  const items = new Map();
  const sf = parse(text);
  for (const stmt of sf.statements) {
    if (!stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    const name = (ts.isVariableStatement(stmt) ? stmt.declarationList.declarations[0]?.name : stmt.name)?.text;
    if (!name) continue;
    const item = items.get(name) ?? { name, docs: [], signatures: [], typeOnly: true };
    const typeOnly = ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt);
    if (!typeOnly) item.typeOnly = false;
    if (ts.isFunctionDeclaration(stmt)) item.callable = true;
    const declaration = stmt
      .getText(sf)
      .split("{")[0]
      .trim()
      .replace(/^export (declare )?/, "")
      .replace(/;$/, "");
    item.signatures.push(declaration);
    for (const doc of stmt.jsDoc ?? []) if (typeof doc.comment === "string") item.docs.push(doc.comment);
    items.set(name, item);
  }
  return items;
}

function imports(sf) {
  const names = new Map(),
    used = new Set(),
    modules = [];
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) {
      if (stmt.name?.text) used.add(stmt.name.text);
      if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) used.add(d.name.text);
      continue;
    }
    const alias = stmt.moduleSpecifier.text;
    const supported = ["typehelm", "typesol", "@typehelm/cli", "@typesol/cli"].includes(alias);
    const clause = stmt.importClause;
    if (clause?.name) used.add(clause.name.text);
    const named = clause?.namedBindings;
    if (named && ts.isNamespaceImport(named)) used.add(named.name.text);
    if (!named || !ts.isNamedImports(named)) continue;
    if (supported) modules.push({ alias, named, clause });
    for (const el of named.elements) {
      used.add(el.name.text);
      if (supported) names.set(el.name.text, el.propertyName?.text ?? el.name.text);
    }
  }
  return { names, used, modules };
}
function importEdit(sf, info, item, alias) {
  if (info.used.has(item.name)) return;
  const module = info.modules[0]?.alias ?? alias;
  if (!["typehelm", "typesol", "@typehelm/cli", "@typesol/cli"].includes(module)) return;
  const target = info.modules.find((m) => m.alias === module && (!m.clause.isTypeOnly || item.typeOnly));
  const insert = (item.typeOnly && !target?.clause.isTypeOnly ? "type " : "") + item.name;
  if (target) {
    const last = target.named.elements.at(-1);
    const start = last?.end ?? target.named.getStart(sf) + 1;
    return { start, end: start, text: (last ? ", " : " ") + insert };
  }
  const start = sf.statements[0]?.getStart(sf) ?? sf.text.length;
  const newline = sf.text.includes("\r\n") ? "\r\n" : "\n";
  return { start, end: start, text: "import { " + insert + ' } from "' + module + '";' + newline };
}

// Suppress completions in comments, strings, member accesses and unrelated imports.
function completions(sf, info, items, offset, alias) {
  const prefix = sf.text.slice(0, offset);
  const match = /[\w$]*$/.exec(prefix)[0];
  const start = offset - match.length;
  if (/\.\s*$/.test(prefix.slice(0, start))) return [];
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, sf.text);
  while (scanner.getTextPos() < offset) {
    const t = scanner.scan();
    if (
      scanner.getTextPos() >= offset &&
      [
        ts.SyntaxKind.SingleLineCommentTrivia,
        ts.SyntaxKind.MultiLineCommentTrivia,
        ts.SyntaxKind.StringLiteral,
        ts.SyntaxKind.NoSubstitutionTemplateLiteral,
        ts.SyntaxKind.TemplateHead,
      ].includes(t)
    )
      return [];
  }
  const within = info.modules.find((m) => offset > m.named.getStart(sf) && offset < m.named.end);
  if (!within && (match.length < 2 || sf.statements.some((s) => ts.isImportDeclaration(s) && offset >= s.getStart(sf) && offset <= s.end))) return [];
  const result = [];
  for (const item of items.values()) {
    if (!item.name.toLowerCase().startsWith(match.toLowerCase()) || info.used.has(item.name)) continue;
    if (within) {
      if (within.clause.isTypeOnly && item.callable && !item.signatures.some((s) => s.startsWith("type "))) continue;
      result.push({ item });
    } else {
      const edit = importEdit(sf, info, item, alias);
      if (edit && edit.start !== start) result.push({ item, edit });
    }
  }
  return result;
}

function span(sf, position) {
  if (!position) return;
  const { line, column, length = 1 } = position;
  if (![line, column, length].every(Number.isSafeInteger) || line < 1 || column < 1 || length < 0 || line > sf.getLineStarts().length) return;
  const start = sf.getLineStarts()[line - 1] + column - 1;
  if (start > sf.getLineEndOfPosition(sf.getLineStarts()[line - 1])) return;
  return { start, end: Math.min(start + length, sf.text.length) };
}

function fix(sf, info, items, alias, d) {
  const proposal = d.debug?.edit;
  const range = span(sf, proposal);
  if (range && range.end - range.start === proposal.length) {
    const before = sf.text.slice(range.start, range.end);
    const after = proposal.replacement;
    const bigint = d.debug.code === "TH1004" && /^(?:0|[1-9](?:_?\d)*|0x[\da-f](?:_?[\da-f])*)$/i.test(before) && after === before + "n";
    const identifier = d.debug.code === "TH1001" && [before, after].every((s) => typeof s === "string" && /^[A-Za-z_$][\w$]*$/.test(s));
    if (bigint || identifier) return { ...range, text: after, title: "Replace " + before + " with " + after };
  }
  const missing = /^Cannot find name '([\w$]+)'/.exec(d.message)?.[1];
  const point = span(sf, d);
  if (missing && point && sf.text.slice(point.start, point.end) === missing && items.has(missing)) {
    const edit = importEdit(sf, info, items.get(missing), alias);
    if (edit) return { ...edit, title: "Import " + missing + " from " + (info.modules[0]?.alias ?? alias) };
  }
}
module.exports = { parse, catalog, imports, completions, span, fix };
