import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const files = new Map([
  ["/", "index.html"],
  ["/app.js", "app.js"],
  ["/runs.js", "runs.js"],
  ["/style.css", "style.css"],
]);
const read = (file: string) => readFileSync("playground/" + file, "utf8");
export function portable() {
  return read("index.html")
    .replace('<link rel="stylesheet" href="style.css">', () => "<style>" + read("style.css") + "</style>")
    .replace(/<script src="(runs|app)\.js"><\/script>/g, (_, name) => "<script>" + read(name + ".js") + "</script>");
}

// For trusted local edits only. Keep the compiler and LiteSVM out of the HTTP process.
function run(input: Buffer) {
  const dir = mkdtempSync(path.join(tmpdir(), "typehelm-play-"));
  return new Promise<string>((resolve, reject) => {
    const worker = execFile(
      process.execPath,
      ["--max-old-space-size=512", "scripts/playground.ts", "--worker", dir],
      { timeout: 20000, killSignal: "SIGKILL" },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      },
    );
    worker.stdin!.on("error", () => {}).end(input);
  }).finally(() => rmSync(dir, { recursive: true, force: true }));
}

export function playgroundServer() {
  let busy = false;
  return createServer(async (req, res) => {
    const reject = (status: number) => {
      res.writeHead(status);
      res.end();
    };
    const host = "127.0.0.1:" + req.socket.localPort;
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    res.setHeader("Cache-Control", "no-store");
    if (req.headers.host !== host) return reject(403);
    const file = files.get(req.url ?? "");
    if (req.method === "GET" && file) {
      res.setHeader("Content-Type", (file === "index.html" ? "text/html" : file === "style.css" ? "text/css" : "text/javascript") + "; charset=utf-8");
      return res.end(read(file).replace('data-mode="offline"', 'data-mode="live"'));
    }
    if (req.method !== "POST" || req.url !== "/run") return reject(404);
    if (req.headers.origin !== "http://" + host || req.headers["content-type"] !== "application/json") return reject(403);
    if (busy) return reject(429);
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const part of req) {
        if ((size += part.length) > 49152) return reject(413);
        chunks.push(part);
      }
    } catch {
      return reject(400);
    }
    if (busy) return reject(429);
    busy = true;
    try {
      const result = await run(Buffer.concat(chunks));
      res.setHeader("Content-Type", "application/json");
      res.end(result);
    } catch {
      reject(422);
    } finally {
      busy = false;
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--export")) {
    mkdirSync("out", { recursive: true });
    writeFileSync("out/TypeHelm.html", portable());
  } else {
    const server = playgroundServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr !== "string") console.log("TypeHelm playground at http://127.0.0.1:" + addr.port);
    });
  }
}
