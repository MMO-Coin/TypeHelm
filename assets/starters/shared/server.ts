import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { address, lamports } from "@solana/kit";
import { testProgram } from "typehelm/testing";
import { engine } from "./engine.ts";
import { scenario } from "./scenario.ts";

// Each reset creates an isolated ledger. No wallet secrets or arbitrary file paths cross the HTTP boundary.
async function start(external?: string) {
  const t = await testProgram("__PROGRAM__", import.meta.url);
  const wallet = external ? undefined : await t.wallet();
  const user = wallet?.address ?? address(external!);
  if (!wallet) t.svm.airdrop(user, lamports(10000000000n));
  const demo = await scenario(t, user);
  const vm = engine(t, user, demo.actions);
  const id = randomUUID();
  const view = () => ({
    id,
    program: t.programId,
    user,
    local: !!wallet,
    slot: t.svm.getClock().slot,
    balance: t.balance(user),
    actions: demo.actions,
    metrics: demo.snapshot(),
  });
  return {
    view,
    async run(body: Record<string, unknown>) {
      if (body.id !== id) throw Error("Session changed. Reset the demo.");
      if (body.op === "advance") vm.advance(5);
      else if (body.op === "submit" && typeof body.wire === "string") return vm.submit(body.wire);
      else if (body.op === "prepare" && typeof body.key === "string" && Array.isArray(body.args)) return vm.prepare(body.key, body.args, wallet);
      else throw Error("Invalid action");
    },
  };
}

const files = new Map([
  ["/", ["index.html", "text/html"]],
  ["/style.css", ["style.css", "text/css"]],
  ["/main.js", ["main.js", "text/javascript"]],
]);
const port = Number(process.env.PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid port");
const host = "127.0.0.1:" + port;
let session: Awaited<ReturnType<typeof start>> | undefined;
let busy = false;
const server = createServer(async (req, res) => {
  const respond = (status: number, data: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  };
  res.setHeader("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.headers.host !== host) return respond(403, { error: "Local access only" });
  if (req.method === "GET" && req.url === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  const file = files.get(req.url ?? "");
  if (req.method === "GET" && file) {
    res.setHeader("Content-Type", file[1] + "; charset=utf-8");
    return res.end(readFileSync(new URL(file[0], import.meta.url)));
  }
  if (req.method !== "POST" || req.url !== "/api") return respond(404, { error: "Not found" });
  if (req.headers.origin !== "http://" + host || req.headers["content-type"] !== "application/json") return respond(403, { error: "Local requests only" });
  if (busy) return respond(409, { error: "A transaction is pending" });
  busy = true;
  try {
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 8192) return respond(413, { error: "Request too large" });
    }
    const body = JSON.parse(text);
    if (body?.op === "reset") {
      session = await start(typeof body.address === "string" ? body.address : undefined);
      return respond(200, session.view());
    }
    if (!session) throw Error("Reset the demo first");
    const result = await session.run(body);
    respond(200, { ...session.view(), ...result });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid request";
    respond(400, { ...session?.view(), error: message.split("\n")[0].slice(0, 200), logs: message.split("\n").slice(1, 30) });
  } finally {
    busy = false;
  }
});
server.listen(port, "127.0.0.1", () => console.log("__APP__ • http://" + host));
