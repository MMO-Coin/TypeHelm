"use strict";
const $ = (id) => document.getElementById(id);
const live = document.documentElement.dataset.mode === "live";
const editor = $("source");
const { demos, version, published } = playground;
let name,
  result,
  pending = false;
const drafts = {};
function element(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function highlight() {
  const text = editor.value;
  const tokens =
    /\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:import|export|interface|type|from|enum|function|void|const|let|return|if)\b|\b(?:\d+n?|true|false|u64|boolean|[A-Z]\w*|\w+(?=\())\b/g;
  const code = document.createDocumentFragment();
  let pos = 0;
  for (const { 0: t, index } of text.matchAll(tokens)) {
    code.append(text.slice(pos, index));
    const cls = t.startsWith("//")
      ? "note"
      : /^["']/.test(t)
        ? "str"
        : /^(\d|true|false)/.test(t)
          ? "val"
          : /^[A-Z]|^u64$|^boolean$/.test(t)
            ? "type"
            : text[index + t.length] === "("
              ? "func"
              : "kw";
    code.append(element("span", t, cls));
    pos = index + t.length;
  }
  code.append(text.slice(pos) + "\n");
  $("highlight").replaceChildren(code);
  $("lines").textContent =
    text
      .split("\n")
      .map((_, i) => i + 1)
      .join("\n") + "\n";
  sync();
}
function sync() {
  $("lines").scrollTop = $("highlight").scrollTop = editor.scrollTop;
  $("highlight").scrollLeft = editor.scrollLeft;
}
function tab(id) {
  $("results").hidden = id !== "output";
  $("json").hidden = id !== "idl";
  for (const key of ["output", "idl"]) $(key).setAttribute("aria-pressed", String(id === key));
}
function show(data, message) {
  result = data;
  $("download").disabled = !data?.zip;
  $("idl").disabled = !data?.idl;
  $("json").textContent = data?.idl ? JSON.stringify(data.idl, null, 2) : "";
  tab("output");
  const box = $("results");
  box.replaceChildren();
  if (!data || data.error) {
    box.append(element("h2", data ? "Diagnostic" : message, data ? "fail" : ""));
    if (data) box.append(element("p", data.error));
    return;
  }
  const reward = name === "reward";
  const field = reward ? "xp" : "count";
  box.append(element("h2", message, "pass"));
  const state = element("div", undefined, "state");
  for (const key of ["before", "after"]) {
    const group = element("div");
    group.append(element("small", key === "before" ? "Before" : "After"), element("strong", data[key][field], key === "after" ? "pass" : ""));
    group.append(element("small", reward ? "XP · claimed " + data[key].claimed : "Counter · count"));
    if (key === "after") state.append(element("span", "→"));
    state.append(group);
  }
  box.append(state, element("h3", "Transaction checks"));
  function check(label, detail) {
    const row = element("div", undefined, "row");
    row.append(element("span", label), element("code", detail));
    box.append(row);
  }
  check("Initialize account", "OK");
  check("Reject another signer", "6000");
  check(reward ? "Claim XP" : "Increment counter", "OK");
  if (reward) check("Reject a second claim", "6001");
  box.append(
    element(
      "p",
      reward
        ? "Each player can claim once. A rejected claim leaves XP unchanged."
        : "Only the owner can change the count. The other signer’s attempt leaves it at zero.",
    ),
  );
}
function loadRun(data) {
  editor.value = data.source;
  highlight();
  editor.scrollTop = editor.scrollHeight - editor.clientHeight > 48 ? editor.scrollHeight : 0;
  editor.scrollLeft = 0;
  sync();
  show(data, "Recorded test passed");
}
function select(key) {
  if (pending || name === key) return;
  if (name) drafts[name] = { source: editor.value, result };
  name = key;
  for (const k of Object.keys(demos)) $(k).setAttribute("aria-pressed", String(k === name));
  $("file").textContent = name + ".ts";
  $("intro").textContent =
    name === "counter"
      ? "Change the increment and check who can update the counter. Try removing the n to see a compiler error."
      : "Change the XP reward and see what happens when a player tries to claim twice.";
  $("values").replaceChildren(
    ...demos[name].map((run) => {
      const button = element("button", run.error ? "Type error" : run.source.match(/\+= (\d+n);/)[1]);
      button.onclick = () => {
        if (!pending) loadRun(run);
      };
      return button;
    }),
  );
  if (drafts[name]) {
    editor.value = drafts[name].source;
    highlight();
    show(drafts[name].result, drafts[name].result?.live ? "Local test passed" : drafts[name].result ? "Recorded test passed" : "Run to check your edits");
  } else loadRun(demos[name][0]);
}
async function run() {
  if (pending) return;
  const source = editor.value;
  if (!live) {
    const match = demos[name].find((r) => r.source === source);
    show(match, "No matching recording");
    if (!match)
      $("results").append(element("p", "Pick one of the values below the editor or run pnpm playground in a built checkout to compile custom edits."));
  } else {
    pending = true;
    editor.readOnly = true;
    document.querySelectorAll("button").forEach((b) => (b.disabled = true));
    show(null, "Running in LiteSVM…");
    let data;
    try {
      const response = await fetch("/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source, name }) });
      if (!response.ok) throw Error();
      data = await response.json();
      data.live = true;
    } catch {
      data = { error: "Could not run the program. Check the local server and use a single file with TypeHelm imports." };
    } finally {
      pending = false;
      editor.readOnly = false;
      document.querySelectorAll("button").forEach((b) => (b.disabled = false));
    }
    show(data, "Local test passed");
  }
  if (matchMedia("(max-width:900px)").matches) $("results").parentElement.scrollIntoView({ block: "start" });
}
$("help").textContent = live
  ? "Ctrl / ⌘ + Enter runs your edits locally."
  : "Offline replay uses recorded runs. Start pnpm playground to compile custom edits.";
$("version").textContent = "v" + version;
$("mode").textContent = live ? "Local compiler · LiteSVM" : "Recorded runs · LiteSVM";
$("download").title = "Starter project with @typehelm/cli " + published;
$("download").onclick = () => {
  if (!result?.zip) return;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([Uint8Array.from(atob(result.zip), (c) => c.charCodeAt(0))], { type: "application/zip" }));
  link.download = "typehelm-" + name + ".zip";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
};
$("run").querySelector("span").textContent = live ? "Run tests" : "Replay";
$("run").onclick = run;
$("reset").onclick = () => loadRun(demos[name][0]);
$("counter").onclick = () => select("counter");
$("reward").onclick = () => select("reward");
$("output").onclick = () => tab("output");
$("idl").onclick = () => tab("idl");
editor.maxLength = 12000;
editor.onscroll = sync;
editor.oninput = () => {
  highlight();
  show(null, live ? "Run to check your edits" : "Replay to check for a recording");
};
editor.onkeydown = (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    run();
  }
};
select("counter");
