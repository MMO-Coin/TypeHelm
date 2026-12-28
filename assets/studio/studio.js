const $ = (id) => document.getElementById(id);
const node = (tag, value, cls) => {
  const el = document.createElement(tag);
  if (value !== undefined) el.textContent = value;
  if (cls) el.className = cls;
  return el;
};
const number = (n) => n.toLocaleString("en-US");
const delta = (n) => (n > 0 ? "+" : "") + number(n);
const set = (id, value) => {
  $(id).textContent = value;
};
let state,
  forms = [],
  selected,
  showLogs = false,
  working = false,
  offline = false;
function lock() {
  const blocked = offline || working || !state?.ledger || state.busy || !!state.problem;
  $("reset").disabled = blocked;
  $("run").disabled = $("advance").disabled = blocked || state?.pending;
}
function fields() {
  const ix = forms[$("instruction").selectedIndex];
  const container = $("fields");
  container.replaceChildren();
  set("error", "");
  if (!ix) return;
  function input(name, kind, choices, value = "", placeholder = "") {
    const field = node("label", name);
    field.prepend(node("small", kind));
    const control = node(choices ? "select" : "input");
    if (choices) for (const [label, v] of choices) control.add(new Option(label, v));
    else {
      control.value = value;
      control.placeholder = placeholder;
      control.autocomplete = "off";
    }
    field.append(control);
    container.append(field);
    return control;
  }
  const l = state.ledger;
  for (const a of ix.args) {
    const kind = typeof a.type === "string" ? a.type : JSON.stringify(a.type);
    input(
      a.name,
      kind,
      a.type === "bool"
        ? [
            ["true", "true"],
            ["false", "false"],
          ]
        : null,
      a.initial ?? "",
      /^([ui]\d+)$/.test(kind) ? "Whole number" : typeof a.type === "object" ? "JSON" : "",
    );
  }
  for (const a of ix.accounts) {
    if (a.signer) {
      const choices = l.wallets.map((w, i) => [(i ? "Guest" : "Developer") + " • " + w.slice(0, 8), w]);
      if (a.optional) choices.push(["Omit", ""]);
      input(a.name, "signer", choices);
    } else {
      const c = input(
        a.name,
        a.address ? "fixed" : a.pda ? "PDA" : a.writable ? "writable" : "read only",
        null,
        a.address ?? (a.pda ? "" : (l.known[a.name] ?? "")),
        a.pda ? "Auto-derive" : a.optional ? "Optional address" : "Account address",
      );
      c.readOnly = !!a.address;
    }
  }
}
function receipt() {
  const list = $("history"),
    detail = $("detail"),
    rows = state.history;
  const item = rows.find((r) => r.id === selected) ?? rows[0];
  list.replaceChildren();
  detail.replaceChildren();
  set("count", rows.length ? rows.length + " / 20" : "");
  $("changes").setAttribute("aria-pressed", String(!showLogs));
  $("logs").setAttribute("aria-pressed", String(showLogs));
  if (!item) {
    list.append(node("span", "Run an instruction to see its compute use and result.", "empty"));
    detail.append(node("span", "Account balances and decoded fields will appear here.", "empty"));
    return;
  }
  const peak = Math.max(1, ...rows.map((r) => r.units));
  for (const r of rows) {
    const button = node("button", undefined, "row");
    button.setAttribute("aria-pressed", String(r === item));
    const meter = node("progress");
    meter.max = peak;
    meter.value = r.units;
    meter.title = number(r.units) + " CU out of a recent peak of " + number(peak);
    meter.setAttribute("aria-hidden", "true");
    button.append(
      node("small", "#" + r.id),
      node("span", r.name + "(" + r.values.join(", ") + ")"),
      meter,
      node("span", number(r.units) + " CU"),
      node("b", r.ok ? "OK" : "Failed", r.ok ? "" : "bad"),
    );
    button.onclick = () => {
      selected = r.id;
      receipt();
    };
    list.append(button);
  }
  detail.append(node("small", "#" + item.id + " • Build " + item.build + " • " + item.name + " • " + number(item.units) + " CU"));
  if (item.delta !== undefined) detail.append(node("small", " • " + delta(item.delta) + " CU vs last matching run"));
  if (!item.ok) {
    const fail = item.failures.find((f) => f.name);
    detail.append(node("pre", [fail?.name, fail?.message, fail?.suggestion, item.error].filter(Boolean).join("\n"), "bad"));
  }
  if (showLogs) {
    detail.append(node("pre", item.logs.join("\n") || "No program logs."));
    return;
  }
  for (const { key, before, after } of item.accounts) {
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    const box = node("details");
    box.open = changed && !!(after?.value || before?.value);
    box.append(node("summary", (changed ? "Changed" : "Unchanged") + " • " + key));
    const pair = node("div", undefined, "pair");
    for (const [label, data] of [
      ["Before", before],
      ["After", after],
    ])
      pair.append(node("pre", label + "\n" + (data ? JSON.stringify(data, null, 2) : "Missing")));
    box.append(pair);
    detail.append(box);
  }
}
function render(next) {
  const previous = state;
  state = next;
  const l = state.ledger;
  set("name", state.name);
  set("status", state.busy && state.tests === "Running" ? "Testing" : state.status);
  set("program", l?.program ?? "");
  set("build", state.build ? "Build " + state.build : "");
  set("tests", state.tests ? "Tests • " + state.tests.split("\n")[0] : "");
  const problem =
    state.problem || (state.pending ? "The program interface changed. Reset the ledger to load the new build." : state.tests.includes("\n") ? state.tests : "");
  $("problem").hidden = !problem;
  set("problem", problem);
  $("status").classList.toggle("bad", !!problem);
  if (l) {
    set("size", number(state.bytes) + " B");
    set("time", number(state.ms) + " ms");
    set("hash", "SHA256 " + state.hash.slice(0, 12));
    set("slot", number(BigInt(l.slot)));
    set("diffsize", state.delta === undefined ? "Compiled binary" : delta(state.delta) + " B since last build");
    const r = state.history[0];
    set("units", r ? number(r.units) + " CU" : "No run yet");
    set(
      "difference",
      !r
        ? "Run an instruction to measure CU."
        : r.build !== state.build
          ? "Last run on build " + r.build
          : r.delta === undefined
            ? "#" + r.id + " • " + r.name
            : delta(r.delta) + " CU vs last matching run",
    );
    $("snapshot").replaceChildren(...Object.entries(l.metrics ?? {}).map(([k, v]) => node("span", k + " • " + v)));
    if (l.wallets[0] !== previous?.ledger?.wallets[0]) {
      selected = undefined;
      forms = [
        ...l.actions.map((a) => ({
          name: a.name,
          label: a.label,
          preset: true,
          args: Object.entries(a.fields).map(([name, v]) => ({ name, type: "u64", initial: String(v) })),
          accounts: [],
        })),
        ...l.instructions,
      ];
      $("instruction").replaceChildren(...forms.map((ix, i) => new Option(ix.label ?? ix.name, i)));
      fields();
    }
    if (r?.id !== previous?.history[0]?.id) selected = undefined;
    receipt();
  }
  lock();
}
async function request(body) {
  if (working) return;
  working = true;
  if (body) {
    set("error", "");
    lock();
  }
  try {
    const response = await fetch(
      body ? "/action" : "/state",
      body
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...body, session: state.session, revision: state.revision }),
          }
        : { headers: !offline && state ? { "If-None-Match": state.session + ":" + state.revision } : {} },
    );
    const data = await response.json();
    if (!response.ok) {
      set("error", data.error);
      return;
    }
    if (offline) set("error", "");
    offline = false;
    if (!data.unchanged) render(data);
  } catch {
    offline = true;
    set("status", "Disconnected");
    set("error", "Check the Studio process in your terminal.");
  } finally {
    working = false;
    lock();
  }
}
$("form").onsubmit = (e) => {
  e.preventDefault();
  const ix = forms[$("instruction").selectedIndex];
  if (!ix || $("run").disabled) return;
  const inputs = Array.from($("fields").querySelectorAll("input,select"), (c) => c.value);
  request({ op: "run", name: ix.name, values: inputs.slice(0, ix.args.length), keys: inputs.slice(ix.args.length), preset: !!ix.preset });
};
$("instruction").onchange = fields;
$("reset").onclick = () => {
  if (confirm("Discard all local accounts and history?")) request({ op: "reset" });
};
$("advance").onclick = () => request({ op: "advance" });
$("changes").onclick = () => {
  showLogs = false;
  if (state) receipt();
};
$("logs").onclick = () => {
  showLogs = true;
  if (state) receipt();
};
request();
setInterval(() => request(), 850);
