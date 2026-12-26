"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { project, resolveCli, graph, check } = require("../project.cjs");
const { parse, catalog, imports, span, completions, fix } = require("../language.cjs");
const root = path.resolve(__dirname, "../../..");
const items = catalog(fs.readFileSync(path.join(root, "lib/typesol.d.ts"), "utf8"));
const apply = (text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end);
const file = "programs/main.ts";
function setup(t, legacy = false) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "typehelm editor "));
  // An aborted compiler may hold its working directory briefly on Windows.
  t.after(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = legacy ? "typesol.json" : "typehelm.json";
  fs.writeFileSync(path.join(folder, config), JSON.stringify({ programs: { main: legacy ? file : { path: file } } }));
  const main = path.join(folder, file);
  fs.mkdirSync(path.dirname(main));
  fs.mkdirSync(path.join(folder, "node_modules"));
  fs.symlinkSync(root, path.join(folder, "node_modules", legacy ? "typesol" : "typehelm"), "junction");
  const p = project(folder, main);
  return { folder, main, p, sdk: resolveCli(p) };
}

test("the parser keeps doc comments and callable overloads", () => {
  assert(items.size > 200);
  assert(items.get("u64").callable);
  assert.match(items.get("mulDiv").docs[0], /double-width/);
  assert(items.get("Signer").typeOnly);
});
test("named imports use the project's own spelling and respect aliases", () => {
  const text = 'import { Signer as Owner, mulDi } from "typesol";';
  const sf = parse(text),
    info = imports(sf);
  assert.equal(info.names.get("Owner"), "Signer");
  const options = completions(sf, info, items, text.indexOf("mulDi") + 5, "typesol");
  assert.deepEqual(
    options.map((x) => x.item.name),
    ["mulDiv", "mulDivCeil"],
  );
  assert(options.every((o) => !o.edit));
});
test("never auto-import inside strings, comments, member expressions or other libraries", () => {
  for (const s of ['"mulDi', "// mulDi", "/* mulDi", "account.mulDi", 'import { mulDi } from "other";']) {
    const sf = parse(s);
    assert.deepEqual(completions(sf, imports(sf), items, s.indexOf("mulDi") + 5, "typehelm"), []);
  }
});
test("a type-only import stays type-only when completing a function", () => {
  const text = 'import type { Signer } from "typesol";\r\nconst v=mulDi';
  const sf = parse(text);
  const [c] = completions(sf, imports(sf), items, text.length, "typehelm");
  assert(apply(text, c.edit).startsWith('import { mulDiv } from "typesol";\r\n' + text));
});
test("entry graph handles unsaved siblings, recursive imports and unrelated files", (t) => {
  const { p, main } = setup(t);
  const helper = path.join(path.dirname(main), "helper.ts");
  const [{ files }] = graph(
    p,
    new Map([
      [main, 'import { f } from "./helper";'],
      [helper, 'import { a } from "./main.js";'],
      ["unused.ts", "bad"],
    ]),
  );
  assert.deepEqual([...files], [main, helper]);
});
test("project lookup stops at the workspace boundary and rejects conflicting configs", (t) => {
  const { folder, main } = setup(t);
  assert.equal(project(path.dirname(main), main), undefined);
  assert.equal(project(folder, path.join(folder, "node_modules/pkg/x.ts")), undefined);
  fs.writeFileSync(path.join(folder, "typesol.json"), "{}");
  assert.throws(() => project(folder, main), /only one/);
});
test("rejects entry paths outside the project", (t) => {
  const { folder, main } = setup(t);
  fs.writeFileSync(path.join(folder, "typehelm.json"), JSON.stringify({ programs: { a: "../outside.ts" } }));
  assert.throws(() => project(folder, main), /inside/);
});
test("invalid coordinates and edits cannot replace arbitrary text", () => {
  const sf = parse("const x = 42;");
  for (const d of [
    { line: 1, column: -1 },
    { line: 1, column: 90 },
    { line: 2, column: 1 },
  ])
    assert.equal(span(sf, d), undefined);
  for (const replacement of ["42;console.log(1)", "3n", "", null]) {
    const d = { debug: { code: "TH1004", edit: { line: 1, column: 11, length: 2, replacement } }, message: "" };
    assert.equal(fix(sf, imports(sf), items, "typehelm", d), undefined);
  }
});
for (const alias of ["typehelm", "typesol"])
  test("compiler edits recheck cleanly in " + alias + " without saving", async (t) => {
    const { folder, main, sdk } = setup(t, alias === "typesol");
    assert.equal(sdk.alias, alias);
    const run = (text) => check(folder, sdk, main, new Map([[main, text]]), new AbortController().signal);
    for (const expr of ["b.value += 42;", "b.vlue += 1n;", "b.value = u64(1n);"]) {
      const text =
        'import { type Mut, type u64 as Amount } from "' +
        alias +
        '";\r\nexport interface Box {value:Amount}\r\nexport function set(b:Mut<Box>):void { ' +
        expr +
        " }";
      const [d] = await run(text);
      const sf = parse(text),
        edit = fix(sf, imports(sf), items, alias, d);
      assert(edit, JSON.stringify(d));
      assert.deepEqual(await run(apply(text, edit)), []);
      assert.equal(fs.existsSync(main), false);
    }
  });
test("old CLI mode still reports errors without --debug", async (t) => {
  const { folder, main, sdk } = setup(t, true);
  const rows = await check(folder, { ...sdk, debug: false }, main, [[main, "export function a():void {const v=1.5;}"]], new AbortController().signal);
  assert(rows.length && rows.every((d) => !d.debug));
});
test("cancelled checks do not return diagnostics", async (t) => {
  const { folder, main, sdk } = setup(t);
  const ctl = new AbortController();
  const result = check(folder, sdk, main, [[main, "bad"]], ctl.signal);
  ctl.abort();
  await assert.rejects(result, { name: "AbortError" });
});
