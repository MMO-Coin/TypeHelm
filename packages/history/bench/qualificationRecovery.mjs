import { readFileSync, writeFileSync, existsSync, renameSync, lstatSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { dataset, width, sha } from "./qualificationDataset.mjs";
import { audit } from "./qualificationAudit.mjs";
const [dir, mode, total, id, workers] = process.argv.slice(2);
const count = Number(total),
  parts = Math.ceil(count / width);
let processed = 0,
  replays = 0;
const start = performance.now();
for (let p = parts - 1 - Number(id); p >= 0; p -= Number(workers)) {
  const file = join(dir, p + ".thar"),
    head = file + ".json";
  if (mode === "audit") {
    const meta = JSON.parse(readFileSync(head, "utf8"));
    assert.equal(meta.part, p);
    assert(lstatSync(file).isFile() && lstatSync(file).size < 2 * 1024 * 1024);
    processed += await audit(p, meta, readFileSync(file));
  } else {
    if (mode === "interrupt" && (p % 5 === 1 || p < Math.floor(parts / 8))) continue;
    if (existsSync(head)) {
      const meta = JSON.parse(readFileSync(head, "utf8"));
      assert.equal(sha(readFileSync(file)), meta.sha256);
      replays++;
      continue;
    }
    const { bytes, meta } = dataset(p, count);
    writeFileSync(file + ".pending", bytes, { flush: true });
    if (mode === "interrupt" && processed >= Math.min(12, Math.max(1, Math.floor(parts / 2)))) {
      console.log("interrupt");
      process.kill(process.pid, "SIGKILL");
      process.exit(79);
    }
    renameSync(file + ".pending", file);
    writeFileSync(head + ".pending", JSON.stringify(meta), { flush: true });
    renameSync(head + ".pending", head);
    processed++;
  }
}
console.log(JSON.stringify({ mode, processed, replays, elapsedMs: performance.now() - start, peakRSS: process.resourceUsage().maxRSS * 1024 }));
