const byId = (id) => document.getElementById(id);
const wallets = [];
let session;
let connected;
const chain = "solana:localnet";
const walletList = byId("wallet");
const api = {
  register(...list) {
    for (const w of list) {
      if (
        wallets.includes(w) ||
        !w.features["standard:connect"] ||
        !w.features["solana:signTransaction"]?.supportedTransactionVersions?.includes(0) ||
        !w.chains.includes(chain)
      )
        continue;
      walletList.querySelector('option[value=""]')?.remove();
      walletList.add(new Option(w.name, String(wallets.push(w) - 1)));
    }
    return () => {
      for (const w of list) {
        const i = wallets.indexOf(w);
        if (i >= 0) {
          wallets[i] = null;
          walletList.querySelector('option[value="' + i + '"]')?.remove();
        }
      }
    };
  },
};
window.addEventListener("wallet-standard:register-wallet", (event) => event.detail(api));
window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));

async function request(body) {
  const response = await fetch("/api", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: session?.id, ...body }) });
  const data = await response.json();
  if (data.metrics && (data.id === session?.id || body.op === "reset")) render(data);
  if (!response.ok) throw Error(data.error);
  return data;
}
function status(text, bad = false) {
  byId("notice").textContent = text;
  byId("notice").classList.toggle("bad", bad);
}
function display(value) {
  const str = String(value);
  return /^\d+$/.test(str) ? BigInt(str).toLocaleString("en-US") : str;
}
function render(data) {
  if (session?.id !== data.id) {
    byId("actions").replaceChildren();
    for (const [key, spec] of Object.entries(data.actions)) {
      const form = document.createElement("form");
      for (const [label, value] of Object.entries(spec.fields)) {
        const wrapper = document.createElement("label");
        wrapper.textContent = label;
        const input = document.createElement("input");
        input.name = label;
        input.required = true;
        input.pattern = "[0-9]{1,20}";
        input.inputMode = "numeric";
        input.value = String(value);
        wrapper.append(input);
        form.append(wrapper);
      }
      const button = document.createElement("button");
      button.textContent = spec.label;
      form.append(button);
      form.onsubmit = (e) => {
        e.preventDefault();
        perform(async () => {
          let result = await request({ op: "prepare", key, args: Array.from(new FormData(form).values()) });
          if (result.unsigned) {
            if (connected?.account.address !== data.user) throw Error("Reconnect your test wallet.");
            status("Review the local transaction in your wallet.");
            const [reply] = await connected.wallet.features["solana:signTransaction"].signTransaction({
              account: connected.account,
              chain,
              transaction: Uint8Array.from(atob(result.unsigned), (c) => c.charCodeAt(0)),
            });
            result = await request({ op: "submit", wire: btoa(String.fromCharCode(...reply.signedTransaction)) });
          }
          status(spec.label + " confirmed locally · " + display(result.units) + " CU");
        });
      };
      byId("actions").append(form);
    }
  }
  session = data;
  byId("metrics").replaceChildren(
    ...Object.entries(data.metrics).map(([label, value]) => {
      const block = document.createElement("div"),
        name = document.createElement("small"),
        amount = document.createElement("b");
      name.textContent = label;
      amount.textContent = display(value);
      block.append(name, amount);
      return block;
    }),
  );
  byId("slot").textContent = data.slot;
  byId("owner").textContent = (data.local ? "Demo · " : "Connected · ") + data.user;
  byId("balance").textContent = display(data.balance) + " lamports";
  byId("log").textContent = [data.program, ...(data.logs ?? [])].join("\n");
}
let busy = false;
async function perform(fn) {
  if (busy) return;
  busy = true;
  document.querySelectorAll("button").forEach((b) => (b.disabled = true));
  status("Working locally...");
  try {
    await fn();
  } catch (error) {
    status(error.message, true);
  } finally {
    busy = false;
    document.querySelectorAll("button").forEach((b) => (b.disabled = false));
  }
}
byId("reset").onclick = () =>
  perform(async () => {
    await request({ op: "reset" });
    connected = undefined;
    status("Ready with a fresh demo wallet.");
  });
byId("connect").onclick = () =>
  perform(async () => {
    const wallet = walletList.value && wallets[Number(walletList.value)];
    if (!wallet) throw Error("Use a Wallet Standard wallet with localnet and v0 signing, or keep the demo wallet.");
    const { accounts } = await wallet.features["standard:connect"].connect();
    const account = accounts.find((a) => a.chains.includes(chain) && a.features.includes("solana:signTransaction"));
    if (!account) throw Error("Select an account that supports localnet signing.");
    await request({ op: "reset", address: account.address });
    connected = { account, wallet };
    status("Connected to the local ledger.");
  });
byId("advance").onclick = () =>
  perform(async () => {
    await request({ op: "advance" });
    status("Advanced five slots.");
  });
byId("reset").click();
