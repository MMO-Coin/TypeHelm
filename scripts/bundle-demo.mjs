// Keep the receipt readable from a file URL, even without an RPC connection.
import { build } from "vite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const [bundle] = await build({
  root: "demo",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    write: false,
    lib: { entry: "main.ts", name: "TypeHelmDemo", formats: ["iife"] },
  },
});
const [script] = bundle.output;
assert.equal(bundle.output.length, 1);
assert.equal(script.type, "chunk");
assert(!script.code.includes("process.env"));
const template = readFileSync("demo/index.html", "utf8");
const html = template
  .replace('<link rel="stylesheet" href="./style.css">', () => "<style>" + readFileSync("demo/style.css", "utf8") + "</style>")
  .replace('<script type="module" src="./main.ts"></script>', () => "<script>" + script.code.replace(/<\/script/gi, "<\\/script") + "</script>");
assert(!html.includes("./main.ts") && !html.includes("./style.css"));
mkdirSync("out/xp-web", { recursive: true });
writeFileSync("out/xp-web/index.html", html);
console.log("Wrote out/xp-web/index.html");
