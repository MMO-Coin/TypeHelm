"use strict";
const vscode = require("vscode");
const path = require("node:path");

function activate(context) {
  const { workspace: ws, languages, window: ui } = vscode;
  if (!ws.isTrusted) return;
  const { project, resolveCli, graph, check, read } = require("./project.cjs");
  const lang = require("./language.cjs");
  const selector = { scheme: "file", language: "typescript" };
  const errors = languages.createDiagnosticCollection("typehelm");
  const output = ui.createOutputChannel("TypeHelm");
  const jobs = new Map(),
    results = new Map(),
    cache = new Map();
  const models = new WeakMap();
  const settings = (uri) => ws.getConfiguration("typehelm", uri);
  const keep = (...items) => context.subscriptions.push(...items);
  const isSource = (doc) => doc?.uri.scheme === "file" && doc.languageId === "typescript" && !doc.fileName.endsWith(".d.ts");
  const range = (doc, r) => new vscode.Range(doc.positionAt(r.start), doc.positionAt(r.end));

  function lookup(doc) {
    if (!isSource(doc)) return;
    const folder = ws.getWorkspaceFolder(doc.uri);
    if (folder) return project(folder.uri.fsPath, doc.fileName);
  }
  function data(doc, p) {
    const old = models.get(doc);
    if (old?.version === doc.version && old.root === p.root && cache.has(old.sdk.types)) return old;
    const sf = lang.parse(doc.getText()),
      info = lang.imports(sf);
    const sdk = resolveCli(p, info.modules[0]?.alias);
    if (!cache.has(sdk.types)) cache.set(sdk.types, lang.catalog(read(sdk.types) ?? ""));
    const result = { sf, info, sdk, items: cache.get(sdk.types), version: doc.version, root: p.root };
    models.set(doc, result);
    return result;
  }
  function intel(doc) {
    try {
      const p = lookup(doc);
      if (!p || (!p.entries.includes(doc.fileName) && !graph(p, opened(p)).some((e) => e.files.has(doc.fileName)))) return;
      return data(doc, p);
    } catch {
      return;
    }
  }
  function opened(p) {
    const buffers = new Map();
    for (const doc of ws.textDocuments)
      if (isSource(doc) && doc.fileName.startsWith(p.root + path.sep)) {
        if (lookup(doc)?.root === p.root) buffers.set(doc.fileName, doc.getText());
      }
    return buffers;
  }
  function docs(item) {
    const md = new vscode.MarkdownString();
    md.appendCodeblock(item.signatures.join("\n"), "typescript");
    for (const doc of item.docs) md.appendText("\n\n" + doc);
    return md;
  }
  const updateCommands = require("./commands.cjs").register(vscode, context, lookup, output, results);
  function clear(root) {
    const old = jobs.get(root);
    if (old) {
      clearTimeout(old.timer);
      old.controller.abort();
      jobs.delete(root);
    }
    for (const [key, r] of results)
      if (r.root === root) {
        results.delete(key);
        errors.delete(r.doc.uri);
      }
    updateCommands();
  }

  // Keep actions for native TypeScript diagnostics, but don't draw the same underline twice.
  function publish(r) {
    const native = languages
      .getDiagnostics(r.doc.uri)
      .filter((d) => d.severity === vscode.DiagnosticSeverity.Error && ["typescript", "ts", "typehelm", "typesol"].includes(d.source));
    const visible = r.rows.filter(({ diagnostic: d }) => !native.some((n) => n.range.start.isEqual(d.range.start))).map((row) => row.diagnostic);
    const key = visible.map((d) => r.doc.offsetAt(d.range.start) + ":" + d.code + ":" + d.message).join("\n");
    if (r.key !== key) {
      r.key = key;
      errors.set(r.doc.uri, visible);
    }
  }

  async function run(p, job) {
    const signal = job.controller.signal;
    const buffers = opened(p);
    const targets = graph(p, buffers).filter((t) => [...t.files].some((file) => buffers.has(file)));
    if (!targets.length) return;
    const collected = new Map();
    for (const { entry, files } of targets) {
      const alias = lang.imports(lang.parse(buffers.get(entry) ?? read(entry) ?? "")).modules[0]?.alias;
      const sdk = resolveCli(p, alias);
      const active = [...buffers].filter(([file]) => files.has(file));
      const diagnostics = await check(p.root, sdk, entry, active, signal);
      if (signal.aborted) return;
      for (const d of diagnostics) {
        if (typeof d.file !== "string" || typeof d.message !== "string") continue;
        const file = path.resolve(p.root, d.file);
        if (!files.has(file) || !buffers.has(file)) continue;
        if (!collected.has(file)) collected.set(file, new Map());
        collected.get(file).set(JSON.stringify([d.line, d.column, d.message]), d);
      }
    }
    let count = 0;
    for (const doc of ws.textDocuments) {
      const found = collected.get(doc.fileName);
      if (!found || signal.aborted || doc.getText() !== buffers.get(doc.fileName)) continue;
      const { sf, info, items, sdk } = data(doc, p);
      const rows = [];
      for (const d of found.values()) {
        const span = lang.span(sf, d);
        if (!span) continue;
        let message = d.message;
        const hint = d.debug?.suggestion;
        if (typeof hint === "string" && !message.includes(hint)) message += "\n" + hint;
        const diagnostic = new vscode.Diagnostic(range(doc, span), message, vscode.DiagnosticSeverity.Error);
        diagnostic.source = "TypeHelm";
        diagnostic.code = d.debug?.code ?? "TypeHelm";
        rows.push({ diagnostic, fix: lang.fix(sf, info, items, sdk.alias, d) });
      }
      const result = { root: p.root, doc, version: doc.version, rows };
      results.set(doc.uri.toString(), result);
      publish(result);
      count += rows.length;
    }
    updateCommands();
    return count;
  }

  function schedule(doc, manual = false) {
    let p;
    try {
      p = lookup(doc);
    } catch (err) {
      output.appendLine(err.message);
      if (manual) ui.showWarningMessage("Check your TypeHelm configuration. " + err.message);
      return;
    }
    if (!p) {
      if (manual) ui.showInformationMessage("Open a program in a folder with typehelm.json or typesol.json.");
      return;
    }
    clear(p.root);
    const config = settings(doc.uri);
    if (!manual && !config.get("checkOnChange", true)) return;
    const job = { controller: new AbortController() };
    jobs.set(p.root, job);
    const start = async () => {
      try {
        const n = await run(p, job);
        if (manual && !job.controller.signal.aborted)
          ui.showInformationMessage(
            n === undefined ? "Open a configured entry or a module it imports." : "TypeHelm found " + n + " errors in open program files.",
          );
      } catch (err) {
        if (!job.controller.signal.aborted) {
          output.appendLine(err.message);
          if (manual) ui.showWarningMessage(err.message);
        }
      }
    };
    if (manual) return start();
    job.timer = setTimeout(start, config.get("delay", 350));
  }
  function refresh() {
    cache.clear();
    for (const root of [...jobs.keys()]) clear(root);
    for (const doc of ws.textDocuments) if (isSource(doc)) schedule(doc);
    updateCommands();
  }
  const watcher = ws.createFileSystemWatcher("**/{typehelm.json,typesol.json,package.json,*.ts}");
  function disk(uri) {
    if (uri.fsPath.split(path.sep).includes("node_modules")) return;
    if (uri.fsPath.endsWith(".ts") && ws.textDocuments.some((d) => d.uri.toString() === uri.toString())) return;
    refresh();
  }
  keep(
    errors,
    output,
    watcher,
    watcher.onDidChange(disk),
    watcher.onDidCreate(disk),
    watcher.onDidDelete(disk),
    {
      dispose() {
        for (const root of [...jobs.keys()]) clear(root);
      },
    },
    vscode.commands.registerCommand("typehelm.check", () => schedule(ui.activeTextEditor?.document, true)),
    ws.onDidOpenTextDocument((doc) => {
      if (isSource(doc)) schedule(doc);
    }),
    ws.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length && isSource(e.document)) schedule(e.document);
    }),
    ws.onDidCloseTextDocument((doc) => {
      if (isSource(doc)) refresh();
    }),
    ws.onDidChangeWorkspaceFolders(refresh),
    ws.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("typehelm")) refresh();
    }),
    languages.onDidChangeDiagnostics((e) => {
      for (const uri of e.uris) {
        const result = results.get(uri.toString());
        if (result && result.doc.version === result.version) publish(result);
      }
    }),
    languages.registerCompletionItemProvider(
      selector,
      {
        provideCompletionItems(doc, pos) {
          const model = intel(doc);
          if (!model) return;
          const { sf, info, items, sdk } = model;
          return lang.completions(sf, info, items, doc.offsetAt(pos), sdk.alias).map(({ item, edit }) => {
            const c = new vscode.CompletionItem(item.name, item.callable ? vscode.CompletionItemKind.Function : vscode.CompletionItemKind.TypeParameter);
            c.detail = "TypeHelm · " + item.signatures[0];
            c.documentation = docs(item);
            if (edit) c.additionalTextEdits = [vscode.TextEdit.replace(range(doc, edit), edit.text)];
            return c;
          });
        },
      },
      "{",
      ",",
    ),
    languages.registerHoverProvider(selector, {
      provideHover(doc, pos) {
        const word = doc.getWordRangeAtPosition(pos);
        if (!word) return;
        const model = intel(doc);
        const name = model?.info.names.get(doc.getText(word));
        const item = name && model.items.get(name);
        if (item) return new vscode.Hover(docs(item), word);
      },
    }),
    languages.registerCodeActionsProvider(
      selector,
      {
        provideCodeActions(doc, selection, ctx) {
          const result = results.get(doc.uri.toString());
          if (!result || result.version !== doc.version || result.doc !== doc) return;
          const actions = [];
          for (const { diagnostic, fix } of result.rows) {
            if (!fix || !diagnostic.range.intersection(selection)) continue;
            const action = new vscode.CodeAction("TypeHelm: " + fix.title, vscode.CodeActionKind.QuickFix);
            action.diagnostics = ctx.diagnostics.filter((d) => d.range.start.isEqual(diagnostic.range.start));
            action.edit = new vscode.WorkspaceEdit();
            action.edit.replace(doc.uri, range(doc, fix), fix.text);
            actions.push(action);
          }
          return actions;
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
  );
  refresh();
}

module.exports = { activate };
