import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { frontier, sha, width } from "./qualificationDataset.mjs";

function bounded(name, cap) {
  const file = lstatSync(name);
  assert(file.isFile() && file.size > 0 && file.size <= cap, "Invalid retained file");
  return readFileSync(name);
}
export function verifyRetention(dir, count, expected) {
  const result = JSON.parse(bounded(join(dir, "result.json"), 65536));
  assert(result.status === "passed" && result.records === count && result.verified === count);
  assert(result.forcedRestart && result.writers.some((x) => x.replays > 0) && result.readers.reduce((n, x) => n + x.processed, 0) === count);
  assert(result.workers === result.readers.length && result.workers === result.writers.length);
  assert([...result.writers, ...result.readers].every((w) => w.elapsedMs > 0 && w.peakRSS > 0));
  assert.equal(result.parts, Math.ceil(count / width));
  const pin = JSON.parse(bounded(join(dir, "pin.json"), 4096));
  assert.deepEqual(pin.root, result.root);
  if (expected !== undefined) assert.equal(result.root.hash, expected);
  const tree = frontier();
  let chain = "",
    raw = 0,
    stored = 0;
  for (let i = 0; i < result.parts; i++) {
    const file = join(dir, i + ".thar"),
      head = bounded(file + ".json", 8192).toString("utf8");
    const meta = JSON.parse(head),
      bytes = bounded(file, 2 << 20);
    assert.equal(meta.part, i);
    assert.equal(Number(meta.root.leafCount), Math.min(width, count - i * width));
    assert.equal(bytes.length, meta.bytes);
    assert.equal(sha(bytes), meta.sha256);
    tree.merge(meta.peaks);
    raw += meta.raw;
    stored += bytes.length + Buffer.byteLength(head);
    chain = sha(chain + head);
  }
  assert.deepEqual(tree.root(count), result.root);
  for (const item of [pin, result]) {
    assert.equal(chain, item.chain);
    assert.equal(raw, item.raw);
    assert.equal(stored, item.stored);
    assert(item.physical > 0);
  }
  return result;
}
