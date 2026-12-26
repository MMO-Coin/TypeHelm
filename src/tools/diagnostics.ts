import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { Diagnostic } from "../compiler/diagnostics.js";
import { printable } from "./clientgen.js";

interface Edit {
  line: number;
  column: number;
  length: number;
  replacement: string;
}
interface Explanation {
  code: string;
  summary: string;
  suggestion?: string;
  edit?: Edit;
}

// Positions use the compiler's one-based UTF-16 coordinates. Only propose a change
// when the syntax tree identifies one literal, never the first number on the line.
function integerEdit(sf: ts.SourceFile, d: Diagnostic): Edit | undefined {
  const start = sf.getPositionOfLineAndCharacter(d.line - 1, d.column - 1);
  const end = start + (d.length ?? 0);
  function literal(node: ts.Node): ts.NumericLiteral | undefined {
    if (ts.isParenthesizedExpression(node)) return literal(node.expression);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) return literal(node.operand);
    return ts.isNumericLiteral(node) && /^(?:0|[1-9](?:_?\d)*|0x[\da-f](?:_?[\da-f])*)$/i.test(node.getText(sf)) ? node : undefined;
  }
  function find(node: ts.Node): ts.NumericLiteral | undefined {
    if (node.getFullStart() > start || node.end < end) return;
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && node.left.getStart(sf) === start && node.left.end === end) return literal(node.right);
      if (node.getStart(sf) === start && node.end === end && node.operatorToken.kind !== ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken) {
        const left = literal(node.left),
          right = literal(node.right);
        return left && right ? undefined : (left ?? right);
      }
    }
    if (ts.isVariableDeclaration(node) && node.name.getStart(sf) === start && node.name.end === end && node.initializer) return literal(node.initializer);
    if (ts.isNumericLiteral(node) && node.getStart(sf) === start && node.end === end) return literal(node);
    return ts.forEachChild(node, find);
  }
  const found = find(sf);
  if (!found) return;
  const { line, character } = sf.getLineAndCharacterOfPosition(found.getStart(sf));
  const value = found.getText(sf);
  return { line: line + 1, column: character + 1, length: value.length, replacement: value + "n" };
}

function explain(d: Diagnostic, source: string | undefined, parse: () => ts.SourceFile): Explanation {
  const message = d.message.split("\n", 1)[0];
  const typo = /Did you mean '([a-zA-Z_$][\w$]*)'\?/.exec(message);
  if (typo && source && d.length && /^[a-zA-Z_$][\w$]*$/.test(source.slice(d.column - 1, d.column - 1 + d.length))) {
    return { code: "TH1001", summary: "Check the spelling of this name.", edit: { line: d.line, column: d.column, length: d.length, replacement: typo[1] } };
  }
  if (/^Cannot find name /.test(message)) {
    return {
      code: "TH1002",
      summary: "This name is missing from the current scope.",
      suggestion: d.hint ?? "Check the spelling or import the name from the module that defines it.",
    };
  }
  if (/cannot be used as a value because it was .*using .*type/.test(message))
    return { code: "TH1003", summary: "A type-only import cannot be called.", suggestion: d.hint ?? "Import the function as a value." };
  if (
    (/cannot be applied to types/.test(message) && /'(?:bigint|-?\d+n)'/.test(message) && /'(?:number|-?\d[\d.]*)'/.test(message)) ||
    /(?:'number'|'-?\d[\d.]*') is not assignable to (?:parameter of )?type 'bigint'/.test(message) ||
    /types '(?:bigint|number)' and '(?:bigint|number)' have no overlap/.test(message)
  ) {
    const edit = source && d.column <= source.length + 1 ? integerEdit(parse(), d) : undefined;
    return {
      code: "TH1004",
      summary: "This expression mixes a JavaScript number with a bigint.",
      edit,
      suggestion: edit ? "Use a bigint literal here." : "Check the units and use matching integer types. For fractional amounts, choose a fixed scale first.",
    };
  }
  if (/read-only property|not writable here|read.only account/i.test(message))
    return {
      code: "TH1005",
      summary: "This operation needs write access.",
      suggestion: "If the account should change, declare it as Mut<T> and pass it as writable. Otherwise keep the calculation in a local variable.",
    };
  if (/^Cannot find module /.test(message))
    return {
      code: "TH1006",
      summary: "The compiler could not resolve this import.",
      suggestion: "Check the relative path and filename casing. Import program types and built-ins from your project's typehelm or typesol module.",
    };
  if (/explicit return type/.test(message))
    return {
      code: "TH1007",
      summary: "The function needs an explicit return type.",
      suggestion: "Add : void for a function with no result, or declare the type of its return value.",
    };
  if (/does not exist in a Solana program/.test(message))
    return {
      code: "TH1008",
      summary: "This JavaScript global is unavailable on chain.",
      suggestion: d.hint ?? "Keep browser and network operations in the client.",
    };
  return { code: "TH1000", summary: "The program did not pass validation.", suggestion: d.hint };
}

/** Keep virtual editor files authoritative, including an empty buffer. */
export function reports(diagnostics: Diagnostic[], sources?: Map<string, string>) {
  const cache = new Map<string, { lines: string[]; parsed?: ts.SourceFile; text: string } | undefined>();
  return diagnostics.map((d) => {
    const file = path.resolve(d.file);
    if (!cache.has(file)) {
      let text = sources?.get(file);
      if (text === undefined) {
        try {
          text = readFileSync(file, "utf8");
        } catch {
          /* A removed file should not hide the original error. */
        }
      }
      cache.set(file, text === undefined ? undefined : { text, lines: text.split(/\r\n?|\n|\u2028|\u2029/) });
    }
    const item = cache.get(file);
    const lines = item?.lines;
    const debug = explain(d, lines?.[d.line - 1], () => (item!.parsed ??= ts.createSourceFile(file, item!.text, ts.ScriptTarget.ESNext, true)));
    return { d, lines, debug };
  });
}

export function jsonDiagnostics(diagnostics: Diagnostic[], debug: boolean, sources?: Map<string, string>) {
  return debug ? reports(diagnostics, sources).map(({ d, debug }) => ({ ...d, debug })) : diagnostics;
}

/** Only suggest an unambiguous typo. Never dispatch a guessed command. */
export function spelling(word: string, choices: string[]): string | undefined {
  if (word.length < 3 || word.length > 64) return;
  const hits = choices.filter((choice) => {
    const [a, b] = word.length <= choice.length ? [word, choice] : [choice, word];
    if (b.length - a.length > 1 || a === b) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    if (a.length !== b.length) return a.slice(i) === b.slice(i + 1);
    return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && b[i] === a[i + 1] && a.slice(i + 2) === b.slice(i + 2));
  });
  return hits.length === 1 ? hits[0] : undefined;
}

const display = (s: string) => printable(s.replaceAll("\t", "    "));
export function showDiagnostics(diagnostics: Diagnostic[], sources?: Map<string, string>, verbose = false) {
  return reports(diagnostics, sources)
    .map(({ d, lines, debug }) => {
      const rel = path.relative(process.cwd(), d.file);
      const shown = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : d.file;
      const [first, ...rest] = d.message.split("\n");
      const out = [printable(shown) + ":" + d.line + ":" + d.column + " - error: " + printable(first)];
      if (verbose) out.push("  [" + debug.code + "] " + debug.summary);
      if (lines && lines[d.line - 1] !== undefined) {
        const begin = verbose ? Math.max(1, d.line - 1) : d.line;
        const end = verbose ? Math.min(lines.length, d.line + 1) : d.line;
        const width = String(end).length;
        for (let n = begin; n <= end; n++) {
          const src = lines[n - 1];
          out.push("  " + String(n).padStart(width) + " | " + display(src));
          if (n === d.line) {
            const before = display(src.slice(0, d.column - 1));
            const under = display(src.slice(d.column - 1, d.column - 1 + (d.length ?? 1)));
            out.push("  " + " ".repeat(width) + " | " + " ".repeat(before.length) + "^".repeat(Math.max(1, under.length)));
          }
        }
      }
      const edit = debug.edit;
      if (edit) {
        const old = lines![edit.line - 1].slice(edit.column - 1, edit.column - 1 + edit.length);
        out.push("  fix: replace " + printable(old) + " with " + printable(edit.replacement) + " at " + edit.line + ":" + edit.column);
      }
      for (const line of rest) {
        if (debug.code === "TH1004" && line === "hint: " + d.hint && (edit || /write 1n/.test(line))) continue;
        out.push("  " + printable(line));
      }
      if (debug.suggestion && (!d.hint || (debug.code === "TH1004" && /write 1n/.test(d.hint))) && !edit) out.push("  hint: " + printable(debug.suggestion));
      return out.join("\n");
    })
    .join("\n\n");
}
