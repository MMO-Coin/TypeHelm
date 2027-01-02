/** Reuse the P1 local validator workload and compare complete runs on the same release. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

type Row = {
  version?: number;
  name?: string;
  cu?: number;
  wireBytes?: number;
  signers?: number;
  remaining?: number;
  fee?: number;
  transactions?: number;
  bytes?: number;
  totalCU?: number;
  totalFee?: number;
  rentRefunded?: string;
  confirmed?: number;
  rejected?: number;
  sharedWritable?: number;
  claims?: number;
  skipped?: string;
  passed?: boolean;
  release?: string;
  binaryBytes?: Record<string, number>;
  paired?: { f1: number; f2: number; cached: number }[];
};

function parse(log: string) {
  const rows: Row[] = log
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
  assert(rows[0]?.release && rows[0].binaryBytes && rows.at(-1)?.passed === true, "Incomplete validator run");
  assert.equal(rows.at(-1)?.release, rows[0].release);
  // Only these independent readers are submitted concurrently. Either may finish first.
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1],
      b = rows[i];
    if (a.name === "cached-1" && b.name === "cached-0" && a.version === b.version) [rows[i - 1], rows[i]] = [b, a];
  }
  return rows;
}
function median(values: number[]) {
  assert(values.length && values.every((n) => Number.isSafeInteger(n) && n > 0), "Invalid measurement");
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2;
}
function comparison(name: string, baseline: number, samples: number[]) {
  const value = median(samples);
  const changePercent = (100 * (value - baseline)) / baseline;
  return { name, baseline, samples, median: value, changePercent: Number(changePercent.toFixed(2)), review: changePercent > 5 };
}

export function qualifyRuns(logs: string[], allowV0Only = false) {
  assert(logs.length >= 3, "At least three complete runs required");
  const runs = logs.map(parse);
  const release = runs[0][0].release!;
  const older = release.startsWith("solana-test-validator 3.1.10 ");
  assert(!older || allowV0Only, "Both transaction versions required");
  const file = older ? "proofs-agave-3.1.10.jsonl" : "proofs-agave-4.5.2.jsonl";
  const base = parse(readFileSync(new URL("../docs/" + file, import.meta.url), "utf8"));
  const shape = (rows: Row[]) => rows.map(({ version, name, skipped, passed }) => [version, name, skipped, passed]);
  for (const run of runs) {
    assert.equal(run[0].release, base[0].release, "Unmatched validator release");
    assert.deepEqual(shape(run), shape(base), "Missing, additional or reordered validator operations");
    for (const [i, ref] of base.entries()) {
      const row = run[i];
      if (ref.wireBytes !== undefined) {
        for (const field of ["wireBytes", "signers", "remaining", "fee"] as const) assert.equal(row[field], ref[field], ref.name + " " + field);
        assert(Number.isSafeInteger(row.cu) && row.cu! > 0);
      }
      if (ref.transactions !== undefined) {
        for (const field of ["transactions", "bytes", "rentRefunded", "totalFee"] as const) assert.equal(row[field], ref[field], ref.name + " " + field);
        const steps = run.filter((s) => s.version === row.version && s.name?.startsWith(row.name + "-"));
        assert.equal(steps.length, row.transactions);
        assert.equal(
          steps.reduce((sum, s) => sum + s.cu!, 0),
          row.totalCU,
        );
        assert.equal(
          steps.reduce((sum, s) => sum + s.wireBytes!, 0),
          row.bytes,
        );
      }
      if (ref.name === "competing-claims") assert(row.confirmed === 1 && row.rejected === 1, "Double consumption or lost claim");
      if (ref.name === "shared-cache") assert(row.claims === 2 && row.sharedWritable === 0, "Independent records collided");
      if (ref.name === "matched-simulations") assert(row.paired?.length === 2 && row.paired.every((p) => p.f1 > 0 && p.f2 > 0 && p.cached > 0));
    }
  }
  const binaries = Object.entries(base[0].binaryBytes!).map(([name, bytes]) =>
    comparison(
      name,
      bytes,
      runs.map((run) => run[0].binaryBytes![name]),
    ),
  );
  const direct = [],
    sessions = [],
    paired = [];
  for (const [i, row] of base.entries()) {
    const id = "v" + row.version + "/" + row.name;
    if (["F1", "F2", "sponsored-F2"].includes(row.name!))
      direct.push(
        comparison(
          id,
          row.cu!,
          runs.map((r) => r[i].cu!),
        ),
      );
    if (row.transactions)
      sessions.push({
        name: id,
        transactions: row.transactions,
        bytes: row.bytes,
        baselineCU: row.totalCU,
        medianCU: median(runs.map((r) => r[i].totalCU!)),
        rentRefunded: row.rentRefunded,
      });
    if (row.paired) {
      const difference = (s: NonNullable<Row["paired"]>[number]) => s.f1 - s.f2;
      paired.push({ version: row.version, baselineDeltaCU: row.paired.map(difference), sampleDeltaCU: runs.flatMap((r) => r[i].paired!.map(difference)) });
    }
  }
  return {
    release,
    runs: runs.length,
    versions: older ? [0] : [0, 1],
    binaries,
    direct,
    sessions,
    paired,
    review: [...binaries, ...direct].filter((s) => s.review).map((s) => s.name),
    peakStackBytes: null,
    peakHeapBytes: null,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const older = args[0] === "--allow-v0-only";
  if (older) args.shift();
  const script = fileURLToPath(new URL("./smoke-proofs.ts", import.meta.url));
  const logs = args.length
    ? args.map((file) => readFileSync(file, "utf8"))
    : Array.from({ length: 3 }, () =>
        execFileSync(process.execPath, [script, ...(older ? ["--allow-v0-only"] : [])], { encoding: "utf8", env: { ...process.env, NO_DNA: "1" } }),
      );
  console.log(JSON.stringify(qualifyRuns(logs, older)));
}
