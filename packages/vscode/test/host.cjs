// Run with --extensionTestsPath against a disposable, installed counter starter.
const v = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(label, fn) {
  const end = Date.now() + 25000;
  do {
    let value;
    try {
      value = await fn();
    } catch (e) {
      // VS Code may cancel a provider query while TypeScript is still updating.
      if (e.name !== "Canceled" && e.name !== "CancellationError") throw e;
    }
    if (value) {
      console.log("PASS " + label);
      return value;
    }
    await sleep(320);
  } while (Date.now() < end);
  throw Error("Timed out waiting for " + label);
}

async function testHost() {
  assert(v.workspace.isTrusted, "Use an isolated trusted test fixture");
  const extension = v.extensions.getExtension("MMO-Coin.typehelm");
  assert(extension);
  await extension.activate();
  const file = path.join(v.workspace.workspaceFolders[0].uri.fsPath, "programs", "counter.ts");
  const doc = await v.workspace.openTextDocument(file);
  const original = doc.getText();
  assert(!doc.isDirty && original.includes("counter.count += by;"));
  const editor = await v.window.showTextDocument(doc);
  async function replace(expression) {
    const content = original.replace("counter.count += by;", expression);
    assert(await editor.edit((e) => e.replace(new v.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), content)));
    assert.equal(doc.getText(), content);
  }
  const at = (token) => doc.positionAt(doc.getText().indexOf(token));
  const invoke = (cmd, ...args) => v.commands.executeCommand(cmd, doc.uri, ...args);
  const actions = async (token) => {
    const p = at(token);
    return (await invoke("vscode.executeCodeActionProvider", new v.Range(p, p), "quickfix")).filter((x) => x.title.startsWith("TypeHelm:"));
  };
  const errors = () => v.languages.getDiagnostics(doc.uri).filter((d) => d.severity === v.DiagnosticSeverity.Error);
  try {
    await replace("const rate = 1.5;\n  counter.count += by;");
    await until("live compiler error", () => errors().some((d) => d.message.includes("no floating-point numbers")));
    await v.commands.executeCommand("typehelm.nextError");
    assert.equal(editor.selection.start.line, at("1.5").line);
    console.log("PASS source error navigation");
    await replace("counter.count += 42;");
    const action = await until("bigint quick fix", async () => (await actions("42;")).find((a) => a.title.includes("42n")));
    assert.equal(errors().filter((d) => d.range.start.line === at("42;").line).length, 1, "duplicate diagnostic");
    assert(await v.workspace.applyEdit(action.edit));
    assert(doc.getText().includes("counter.count += 42n;"));
    await until("errors clear after edit", () => !errors().length);
    await replace("counter.coutn += by;");
    await until("spelling correction", async () => (await actions("coutn")).some((a) => a.title.endsWith("with count")));
    await replace("counter.count += 1.25;");
    await v.commands.executeCommand("typehelm.check");
    const decimalActions = await until("fractional literal actions resolved", () => actions("1.25"));
    assert.equal(decimalActions.length, 0);
    await replace("counter.count += mulDi;");
    const pos = doc.positionAt(doc.getText().indexOf("mulDi;") + 5);
    await until("IntelliSense with auto-import", async () =>
      (await invoke("vscode.executeCompletionItemProvider", pos, undefined, 100)).items.some(
        (i) => i.label === "mulDiv" && i.detail?.includes("TypeHelm") && i.additionalTextEdits?.length,
      ),
    );
    const hovers = await invoke("vscode.executeHoverProvider", at("Mut<Signer>"));
    assert(hovers.flatMap((h) => h.contents).some((c) => String(c.value).includes("type Mut<")));
    await replace("counter.count += u32(1n);");
    const imp = await until("missing import", async () => (await actions("u32(")).find((a) => a.title.includes("Import u32")));
    assert(await v.workspace.applyEdit(imp.edit));
    assert(doc.getText().split("\n")[0].includes("u32"));
    await replace("counter.count += by;");
    await v.commands.executeCommand("typehelm.check");
    await until("manual check", () => !errors().length);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    // Explicit opt-in only for a disposable project containing the navigation fixture.
    if (process.env.TYPEHELM_RUN_FIXTURE === "1") {
      await v.commands.executeCommand("workbench.action.files.revert");
      const build = await v.commands.executeCommand("typehelm.build");
      assert.equal(build?.ok, true, "Build command failed");
      const test = await v.commands.executeCommand("typehelm.test");
      assert.equal(test?.phase, "Tests");
      assert.equal(test?.ok, false);
      const failure = test.issues.find((x) => x.file.endsWith("navigation.test.ts"));
      assert.equal(failure?.line, 5);
      await v.commands.executeCommand("typehelm.nextError");
      const target = v.window.activeTextEditor;
      assert.equal(path.relative(target.document.fileName, failure.file), "");
      assert.equal(target.selection.start.line, 4);
      assert.equal(target.selection.start.character, 12);
      console.log("PASS build, test and assertion navigation");
    }
    console.log("PASS TypeHelm VS Code integration");
  } finally {
    if (v.window.activeTextEditor?.document === doc) await v.commands.executeCommand("workbench.action.files.revert");
  }
}
exports.run = async () => {
  try {
    await testHost();
    if (process.env.TYPEHELM_HOST_RESULT) fs.writeFileSync(process.env.TYPEHELM_HOST_RESULT, JSON.stringify({ passed: true, version: v.version }));
  } catch (err) {
    if (process.env.TYPEHELM_HOST_RESULT)
      fs.writeFileSync(
        process.env.TYPEHELM_HOST_RESULT,
        JSON.stringify({
          passed: false,
          error: err.message,
          logs: v.workspace.textDocuments
            .filter((d) => d.fileName.endsWith("counter.ts"))
            .flatMap((d) => v.languages.getDiagnostics(d.uri).map((x) => [x.source, x.message])),
        }),
      );
    throw err;
  }
};
