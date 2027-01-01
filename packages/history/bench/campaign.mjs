import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, join } from "node:path";
import assert from "node:assert/strict";
import { sizes } from "./workloads.mjs";
import { retainedSummary } from "./report.mjs";
import { verifyRetention } from "./retention.mjs";

const directory = resolve(process.argv[2]),
  target = Number(process.argv[3]),
  workers = Number(process.argv[4] ?? 6);
assert(sizes.includes(target) && Number.isInteger(workers) && workers >= 1 && workers <= 8, "Pass an output directory, a ladder stage and 1 to 8 workers");
mkdirSync(directory, { recursive: true });
const release = process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL("../../../tools/history-conformance/target", import.meta.url));
const rust = join(release, "release", "history-conformance" + (process.platform === "win32" ? ".exe" : ""));
const script = fileURLToPath(new URL("./qualification.mjs", import.meta.url));
const pins = execFileSync(rust, ["pins", String(target), String(workers)], { windowsHide: true, encoding: "utf8" })
  .trim()
  .split(/\r?\n/)
  .map((s) => JSON.parse(s));
const stages = sizes.filter((n) => n <= target);
assert.deepEqual(
  pins.map((p) => p.records),
  stages,
);
for (const { records, expected } of pins) {
  const dir = join(directory, String(records));
  const complete = existsSync(join(dir, "result.json"));
  if (!complete) {
    const { bavail, bsize } = statfsSync(directory);
    assert(bavail * bsize > records * 540 + 2 ** 30, "Insufficient capacity for next stage");
    execFileSync(process.execPath, [script, dir, String(records), String(workers), expected], { windowsHide: true, stdio: "inherit" });
  }
  const result = verifyRetention(dir, records, expected);
  console.log(JSON.stringify({ ...retainedSummary(result), previousRun: complete, independentRoot: "matched" }));
}
