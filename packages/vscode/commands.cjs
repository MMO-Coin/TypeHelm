"use strict";
const path = require("node:path");
const { runProject } = require("./runner.cjs");

function register(v, context, lookup, output, live) {
  const { workspace: ws, window: ui, commands } = v;
  const buildErrors = v.languages.createDiagnosticCollection("typehelm-run");
  const failures = new Map(),
    running = new Map();
  const keep = (...items) => context.subscriptions.push(...items);

  function active() {
    if (!ws.isTrusted) return;
    try {
      return lookup(ui.activeTextEditor?.document);
    } catch {
      return;
    }
  }
  function targets(root) {
    const rows = [];
    for (const result of live.values())
      if (result.root === root && result.doc.version === result.version)
        for (const row of result.rows) rows.push({ uri: result.doc.uri, range: row.diagnostic.range });
    for (const failure of failures.get(root) ?? [])
      if (!rows.some((r) => r.uri.fsPath === failure.uri.fsPath && r.range.start.isEqual(failure.range.start))) rows.push(failure);
    return rows.sort((a, b) => a.uri.fsPath.localeCompare(b.uri.fsPath) || a.range.start.compareTo(b.range.start));
  }
  function update() {
    const p = active();
    void commands.executeCommand("setContext", "typehelm.projectActive", !!p);
    void commands.executeCommand("setContext", "typehelm.hasErrors", !!p && targets(p.root).length > 0);
  }
  function clear(root) {
    for (const r of failures.get(root) ?? []) buildErrors.delete(r.uri);
    failures.delete(root);
    update();
  }
  async function jump(first) {
    const p = active();
    if (!p) return;
    const rows = targets(p.root);
    if (!rows.length) {
      ui.showInformationMessage("No TypeHelm errors in this project.");
      return;
    }
    const editor = ui.activeTextEditor;
    const name = editor.document.fileName;
    const item = first
      ? rows[0]
      : (rows.find((r) => r.uri.fsPath.localeCompare(name) > 0 || (r.uri.fsPath === name && r.range.start.isAfter(editor.selection.start))) ?? rows[0]);
    const doc = await ws.openTextDocument(item.uri);
    const selection = doc.validateRange(item.range);
    const target = editor.document === doc ? editor : await ui.showTextDocument(doc, { preview: true });
    target.selection = new v.Selection(selection.start, selection.end);
    target.revealRange(selection, v.TextEditorRevealType.InCenterIfOutsideViewport);
  }
  function display(root, issues) {
    const rows = [],
      files = new Map();
    for (const d of issues) {
      const uri = v.Uri.file(d.file);
      const range = new v.Range(d.line - 1, d.column - 1, d.line - 1, d.column - 1 + d.length);
      rows.push({ uri, range });
      output.appendLine(path.relative(root, d.file) + ":" + d.line + ":" + d.column + "  " + d.message);
      const duplicate = v.languages.getDiagnostics(uri).some((x) => x.severity === v.DiagnosticSeverity.Error && x.range.start.isEqual(range.start));
      if (duplicate) continue;
      const diagnostic = new v.Diagnostic(range, d.message, v.DiagnosticSeverity.Error);
      diagnostic.source = "TypeHelm run";
      if (!files.has(d.file)) files.set(d.file, []);
      files.get(d.file).push(diagnostic);
    }
    failures.set(root, rows);
    for (const [name, list] of files) buildErrors.set(v.Uri.file(name), list);
    update();
  }
  function belongs(root, doc) {
    if (doc.uri.scheme !== "file") return false;
    const rel = path.relative(root, doc.fileName);
    return !path.isAbsolute(rel) && !rel.startsWith(".." + path.sep) && /\.(?:[cm]?[jt]sx?|json)$/.test(rel);
  }
  async function launch(tests) {
    const p = active();
    if (!p) {
      ui.showInformationMessage("Open a TypeScript file in a trusted TypeHelm or TypeSOL project.");
      return;
    }
    const root = p.root;
    if (running.has(root)) {
      ui.showInformationMessage("A TypeHelm run is already active for this project.");
      return;
    }
    const ctrl = new AbortController();
    running.set(root, ctrl);
    const title = tests ? "TypeHelm: Build and test" : "TypeHelm: Build";
    try {
      const dirty = ws.textDocuments.filter((d) => d.isDirty && belongs(root, d));
      if (dirty.length) {
        const action = tests ? "Save and Test" : "Save and Build";
        if (
          (await ui.showWarningMessage("Save " + dirty.length + " edited source or configuration file(s) in this project?", { modal: true }, action)) !== action
        )
          return;
        for (const d of dirty) if (!(await d.save())) throw Error("Could not save " + path.basename(d.fileName));
      }
      if (ws.textDocuments.some((d) => d.isDirty && belongs(root, d))) throw Error("Project files changed. Save your edits and try again.");
      clear(root);
      const current = active();
      if (!current || current.root !== root) throw Error("The active project changed. Try again.");
      output.appendLine("\n" + title + " | " + root);
      const result = await ui.withProgress({ location: v.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
        const cancel = token.onCancellationRequested(() => ctrl.abort());
        const changed = ws.onDidChangeTextDocument((e) => {
          if (e.contentChanges.length && e.document.isDirty && belongs(root, e.document)) ctrl.abort();
        });
        try {
          return await runProject(current, tests, ctrl.signal, (message) => {
            if (!message) return;
            progress.report({ message: message.split("\n")[0].slice(0, 110) });
            output.appendLine(message);
          });
        } finally {
          cancel.dispose();
          changed.dispose();
        }
      });
      ctrl.signal.throwIfAborted();
      display(root, result.issues);
      if (result.ok) ui.setStatusBarMessage("$(check) TypeHelm: " + (result.summary || "Build succeeded"), 6000);
      else {
        output.show(true);
        const choices = result.issues.length ? ["Go to Error", "Show Output"] : ["Show Output"];
        void ui.showErrorMessage("TypeHelm: " + result.phase + " failed." + (result.summary ? " " + result.summary : ""), ...choices).then((action) => {
          if (action === "Go to Error" && active()?.root === root) void jump(true);
          if (action === "Show Output") output.show(true);
        });
      }
      return result;
    } catch (error) {
      if (ctrl.signal.aborted) {
        output.appendLine("Run cancelled.");
        ui.setStatusBarMessage("TypeHelm run cancelled", 4000);
        return;
      }
      output.appendLine(error.message);
      output.show(true);
      ui.showErrorMessage("TypeHelm: " + error.message);
    } finally {
      running.delete(root);
    }
  }
  keep(
    buildErrors,
    commands.registerCommand("typehelm.build", () => launch(false)),
    commands.registerCommand("typehelm.test", () => launch(true)),
    commands.registerCommand("typehelm.nextError", () => jump(false)),
    ui.onDidChangeActiveTextEditor(update),
    ws.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length) for (const root of failures.keys()) if (belongs(root, e.document)) clear(root);
    }),
    ws.onDidChangeWorkspaceFolders(() => {
      for (const root of failures.keys()) clear(root);
      update();
    }),
    {
      dispose() {
        for (const ctrl of running.values()) ctrl.abort();
      },
    },
  );
  update();
  return update;
}
module.exports = { register };
