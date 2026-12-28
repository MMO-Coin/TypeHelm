import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { programPaths, type Workspace } from "../workspace.js";
import type { Artifact, newLedger } from "./studio-ledger.js";

type Ledger = Awaited<ReturnType<typeof newLedger>>;
type Receipt = Awaited<ReturnType<Ledger["execute"]>> & { build: number; id: number; delta?: number };
const json = (obj: unknown) => JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? String(v) : v));
const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(-4096);
const run = promisify(execFile);
const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/studio.css", ["studio.css", "text/css"]],
  ["/studio.js", ["studio.js", "text/javascript"]],
]);
type Settings = { port: number; auto?: boolean; test?: boolean; app?: boolean };

export async function startStudio(ws: Workspace, name: string, options: Settings) {
  const files = programPaths(ws, name);
  const dir = path.dirname(files.entry);
  const base = path.join(files.outDir, path.basename(files.entry, ".ts"));
  const root = ws.root;
  const session = randomUUID();
  const { newLedger } = await import("./studio-ledger.js").catch((e) => {
    if (e.code === "ERR_MODULE_NOT_FOUND" && String(e.message).includes("litesvm")) throw Error("Install litesvm in this project to use Dev Studio.");
    throw e;
  });
  const stop = new AbortController();
  let revision = 0,
    build = 0,
    sequence = 0,
    ms = 0,
    delta: number | undefined;
  let artifact: Artifact | undefined, pending: Artifact | undefined, ledger: Ledger | undefined;
  let busy = false,
    problem = "",
    tests = "",
    status = "Starting",
    stamp = "",
    watched = [files.entry];
  let history: Receipt[] = [];
  let last = new Map<string, number>();
  // Read the sources recorded by the compiler, including imports outside programs/.
  function fingerprint() {
    const entries = new Set(watched);
    if (options.test) entries.add(path.join(root, "tests", name + ".test.ts"));
    // A failed import can be fixed by adding a sibling file without editing the entry.
    const siblings: string[] = [];
    for (const folder of new Set(watched.map((f) => path.dirname(f)))) {
      try {
        for (const f of readdirSync(folder)) if (f.endsWith(".ts")) siblings.push(path.join(folder, f));
      } catch {}
    }
    return [...entries]
      .sort()
      .map((f) => {
        try {
          return f + ":" + sha(readFileSync(f));
        } catch {
          return f + ":missing";
        }
      })
      .concat(siblings.sort())
      .join("|");
  }
  function activate(next: Artifact) {
    delta = artifact ? next.bytes.length - artifact.bytes.length : undefined;
    artifact = next;
    pending = undefined;
    build++;
  }
  async function fresh(next: Artifact) {
    const scenario = options.app ? (await import(pathToFileURL(path.join(root, "app/scenario.ts")).href)).scenario : undefined;
    if (options.app && typeof scenario !== "function") throw Error("app/scenario.ts must export scenario.");
    ledger = await newLedger(next, ws.accounts, scenario);
    last = new Map();
    history = [];
  }
  async function rebuild() {
    busy = true;
    problem = "";
    tests = "";
    status = "Building";
    revision++;
    const start = Date.now();
    const opts = { cwd: root, signal: stop.signal, timeout: 120000, maxBuffer: 1024 * 1024, windowsHide: true };
    try {
      const cli = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
      await run(process.execPath, [cli, "build", name, "--quiet", ...(options.auto ? ["--auto"] : [])], options.auto ? { ...opts, timeout: 900000 } : opts);
      const manifest = JSON.parse(readFileSync(base + ".build.json", "utf8"));
      const bytes = readFileSync(base + ".so"),
        idl = JSON.parse(readFileSync(base + ".json", "utf8"));
      if (manifest.binary !== sha(bytes)) throw Error("Build changed. Save again to rebuild.");
      watched = Object.keys(manifest.sources)
        .filter((f) => !f.startsWith("<runtime>/"))
        .map((f) => path.resolve(dir, f));
      const observed = fingerprint();
      if (Object.entries(manifest.sources).some(([f, h]) => !f.startsWith("<runtime>/") && sha(readFileSync(path.resolve(dir, f))) !== h)) {
        stamp = "";
        return;
      }
      const next = { bytes, idl, hash: manifest.binary };
      pending = undefined;
      if (!ledger) await fresh(next);
      else if (ledger.compatible(next)) ledger.reload(next);
      else if (options.app) throw Error("The program interface changed. Restart Studio to load the new app client.");
      else pending = next;
      if (!pending) activate(next);
      ms = Date.now() - start;
      stamp = observed;
      status = pending ? "Reset required" : "Ready";
      if (options.test) {
        tests = "Running";
        revision++;
        const runner = path.join(root, "node_modules/vitest/vitest.mjs"),
          filter = "tests/" + name + ".test.ts";
        if (!existsSync(path.join(root, filter))) tests = "No matching test file";
        else
          try {
            await run(process.execPath, [runner, "run", filter], opts);
            tests = "Passed";
          } catch (e) {
            tests = "Failed\n" + message(e);
          }
      }
    } catch (e) {
      pending = undefined;
      problem = message(e);
      status = "Build failed";
    } finally {
      busy = false;
      revision++;
    }
  }
  let queued = "";
  function tick() {
    if (busy || stop.signal.aborted) return;
    const next = fingerprint();
    if (next === stamp) {
      queued = "";
      return;
    }
    if (queued !== next) {
      queued = next;
      return;
    }
    stamp = next;
    queued = "";
    void rebuild();
  }
  function state() {
    return {
      session,
      revision,
      name,
      status,
      busy,
      problem,
      tests,
      build,
      ms,
      delta,
      bytes: artifact?.bytes.length,
      hash: artifact?.hash,
      pending: !!pending,
      ledger: ledger?.view(),
      history,
    };
  }
  async function act(body: Record<string, unknown>) {
    if (body.session !== session || body.revision !== revision) throw Error("Session changed. Try again.");
    if (busy || !ledger || !artifact || problem) throw Error("Wait for a successful build.");
    busy = true;
    try {
      if (body.op === "reset") {
        await fresh(pending ?? artifact);
        if (pending) activate(pending);
        status = "Ready";
        return;
      }
      if (pending) throw Error("Reset the ledger for the new interface.");
      if (body.op === "advance") {
        ledger.advance();
        return;
      }
      const { name, values, keys, preset } = body;
      if (
        body.op !== "run" ||
        typeof name !== "string" ||
        typeof preset !== "boolean" ||
        !Array.isArray(values) ||
        !Array.isArray(keys) ||
        ![...values, ...keys].every((v) => typeof v === "string")
      )
        throw Error("Invalid instruction request.");
      const result = await ledger.execute(name, values, keys, preset);
      const key = json([preset, name, values, result.accounts.map((a) => a.key), result.ok]);
      const previous = last.get(key);
      if (last.size >= 100) last.delete(last.keys().next().value!);
      last.set(key, result.units);
      history.unshift({ ...result, id: ++sequence, build, delta: previous === undefined ? undefined : result.units - previous });
      history.length = Math.min(history.length, 20);
    } finally {
      busy = false;
      revision++;
    }
  }

  let host = "";
  const server = createServer(async (req, res) => {
    const reply = (code: number, value: unknown) => {
      const content = json(value);
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(content);
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) return reply(403, { error: "Local access only." });
      const file = assets.get(req.url ?? "");
      if (req.method === "GET" && file) {
        const data = readFileSync(new URL("../../assets/studio/" + file[0], import.meta.url));
        res.writeHead(200, { "Content-Type": file[1] + "; charset=utf-8" });
        res.end(data);
        return;
      }
      if (req.method === "GET" && req.url === "/state")
        return reply(200, req.headers["if-none-match"] === session + ":" + revision ? { unchanged: true } : state());
      if (req.method !== "POST" || req.url !== "/action") return reply(404, { error: "Not found." });
      if (req.headers.origin !== "http://" + host || req.headers["content-type"] !== "application/json")
        return reply(403, { error: "Expected a same-origin JSON request." });
      let input = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        input += chunk;
        if (input.length > 16384) return reply(413, { error: "Input too long." });
      }
      const body = JSON.parse(input);
      if (!body || typeof body !== "object") throw Error("Invalid request.");
      await act(body);
      reply(200, state());
    } catch (e) {
      reply(400, { error: message(e) });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", resolve);
  });
  host = "127.0.0.1:" + (server.address() as { port: number }).port;
  stamp = fingerprint();
  void rebuild();
  const timer = setInterval(tick, 350);
  return {
    url: "http://" + host,
    close: () => {
      clearInterval(timer);
      stop.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
