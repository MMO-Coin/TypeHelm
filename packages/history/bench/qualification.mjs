import { verifyRetention } from "./retention.mjs";
import { startMetrics } from "./metrics.mjs";
import { retainedSummary, csv } from "./report.mjs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync, statfsSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { frontier, width, sha } from "./qualificationDataset.mjs";
import { sizes } from "./workloads.mjs";
const dir = resolve(process.argv[2]),
  count = Number(process.argv[3]),
  workers = Number(process.argv[4] ?? 4);
assert(Number.isInteger(count) && count > 0 && (count < 1_000_000 || sizes.includes(count)));
assert(Number.isInteger(workers) && workers > 0 && workers <= 8);
const stage = sizes.indexOf(count);
const meter = startMetrics(512 << 20);
const trusted = process.argv[5];
if (trusted !== undefined) assert.match(trusted, /^[a-f0-9]{64}$/);
if (count >= 50000000) assert(trusted, "Manual stages require an independently generated root. Use history:qualify.");
if (stage > 0) {
  const previousDir = join(dir, "..", String(sizes[stage - 1]));
  verifyRetention(previousDir, sizes[stage - 1]);
}
const { bavail, bsize } = statfsSync(resolve(dir, ".."));
assert(bavail * bsize > count * 540 + 2 ** 30, "Insufficient disk reserve");
mkdirSync(dir);
const parts = Math.ceil(count / width),
  start = performance.now();
function child(mode, id = 0, n = 1) {
  return new Promise((ok, fail) => {
    const p = spawn(process.execPath, [fileURLToPath(new URL("./qualificationRecovery.mjs", import.meta.url)), dir, mode, count, id, n], {
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    });
    let output = "";
    p.stdout.on("data", (b) => (output += b));
    p.on("error", fail);
    p.on("close", (code, signal) => {
      if (mode === "interrupt" && output.trim() === "interrupt" && (signal === "SIGKILL" || code === 79 || code === 1)) return ok(null);
      if (code !== 0) return fail(new Error(mode + " failed " + code));
      try {
        ok(JSON.parse(output));
      } catch (e) {
        fail(e);
      }
    });
  });
}
const run = (mode) => Promise.all(Array.from({ length: workers }, (_, i) => child(mode, i, workers)));
if (parts >= 5) await child("interrupt");
const restartMs = performance.now() - start;
const writers = await run("write");
if (parts >= 5) assert(writers.some((w) => w.replays > 0));
function summarize() {
  const global = frontier();
  let raw = 0,
    stored = 0,
    physical = 0,
    chain = "";
  for (let p = 0; p < parts; p++) {
    const name = join(dir, p + ".thar"),
      head = name + ".json",
      text = readFileSync(head, "utf8"),
      meta = JSON.parse(text);
    assert.equal(meta.part, p);
    assert.equal(Number(meta.root.leafCount), Math.min(width, count - p * width));
    assert.equal(statSync(name).size, meta.bytes);
    raw += meta.raw;
    stored += meta.bytes + text.length;
    for (const file of [name, head]) {
      const stat = statSync(file);
      physical += stat.blocks ? stat.blocks * 512 : Math.ceil(stat.size / bsize) * bsize;
    }
    chain = sha(chain + text);
    global.merge(meta.peaks);
  }
  return { chain, raw, stored, physical, root: global.root(count) };
}
const expected = summarize();
if (trusted !== undefined) assert.equal(expected.root.hash, trusted);
const retainedMs = performance.now() - start;
writeFileSync(join(dir, "pin.json"), JSON.stringify(expected), { flag: "wx", flush: true });
console.log(JSON.stringify({ stage: "retained", count, parts, ...expected }));
const readers = await run("audit");
assert.deepEqual(summarize(), expected);
const verified = readers.reduce((n, w) => n + w.processed, 0);
assert.equal(verified, count);
const result = {
  environment: meter.environment,
  parent: meter.finish(),
  externalRootMatched: trusted !== undefined,
  restartMs,
  retainedMs,
  status: stage < 0 ? "rehearsal" : "passed",
  records: count,
  verified,
  parts,
  workers,
  forcedRestart: parts >= 5,
  syntheticProviders: true,
  ...expected,
  writers,
  readers,
  elapsedMs: performance.now() - start,
  node: process.version,
  host: process.platform,
};
writeFileSync(join(dir, "result.csv"), csv([retainedSummary(result)]), { flag: "wx", flush: true });
writeFileSync(join(dir, "result.json"), JSON.stringify(result), { flag: "wx", flush: true });
console.log(JSON.stringify(result));
