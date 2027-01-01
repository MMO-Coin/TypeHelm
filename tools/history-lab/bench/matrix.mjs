import { load, decode } from "../src/portableRoaring.mjs";
import { coverageMatrix, missingPositions } from "../../../packages/history/bench/workloads.mjs";
import { startMetrics } from "../../../packages/history/bench/metrics.mjs";
import { resolveScaleLimits } from "../../../packages/history/dist/scaleLimits.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const [index = "0", ram = "256", kind] = process.argv.slice(2);
const inputs = [...coverageMatrix()];
if (kind) {
  const input = inputs[Number(index)];
  assert(input && ["packed", "native", "wasm"].includes(kind));
  const metrics = startMetrics(resolveScaleLimits(Number(ram)).maxRssBytes);
  const R = await load(kind),
    packed = kind === "packed";
  const it = missingPositions(input);
  let next = it.next(),
    start = 0,
    missing = 0,
    serialized = 0;
  for (let p = 0; p < input.partitions; p++) {
    const end = Math.floor(((p + 1) * input.positions) / input.partitions);
    while (start < end) {
      const stop = Math.min(end, start + 65536),
        size = stop - start,
        bits = packed ? new R(size) : new R();
      while (!next.done && next.value < stop) {
        bits.add(next.value - start);
        next = it.next();
      }
      if (!packed) bits.runOptimize();
      const bytes = packed ? bits.toBytes() : bits.serialize(true);
      const copy = packed ? R.fromBytes(bytes, size) : decode(R, bytes, size);
      missing += packed ? copy.count() : copy.size;
      serialized += bytes.length;
      bits.dispose?.();
      copy.dispose?.();
      start = stop;
    }
    if (p % 64 === 0) metrics.sample();
  }
  assert(next.done && missing === (input.positions * input.percent) / 100);
  console.log(JSON.stringify({ kind, ...input, profileMiB: Number(ram), missing, serialized, environment: metrics.environment, ...metrics.finish() }));
} else {
  const ids = index === "all" ? inputs.keys() : [Number(index)];
  for (const id of ids)
    for (const profile of ram === "all" ? [128, 256, 512, 1024, 2048] : [Number(ram)])
      for (const backend of ["packed", "native", "wasm"]) {
        const values = execFileSync(
          process.execPath,
          [
            ...(profile === 128 ? ["--max-old-space-size=40", "--max-semi-space-size=2"] : []),
            fileURLToPath(import.meta.url),
            String(id),
            String(profile),
            backend,
          ],
          { windowsHide: true },
        );
        process.stdout.write(values);
      }
}
