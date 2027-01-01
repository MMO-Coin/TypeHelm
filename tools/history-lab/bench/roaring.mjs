import { load, decode } from "../src/portableRoaring.mjs";
import { execFileSync } from "node:child_process";
const kind = process.argv[2];
if (!kind) {
  for (const k of ["packed", "native", "wasm"]) process.stdout.write(execFileSync(process.execPath, [process.argv[1], k], { windowsHide: true }));
} else {
  const base = process.memoryUsage(),
    start = performance.now(),
    R = await load(kind),
    initMs = performance.now() - start;
  const pack = kind === "packed";
  let bytes = 0,
    cardinality = 0;
  const times = {};
  function time(name, f) {
    const start = performance.now();
    const out = f();
    times[name] = (times[name] ?? 0) + performance.now() - start;
    return out;
  }
  for (let i = 0; i < 50; i++) {
    const v = new R(),
      q = new R();
    time("insert", () => {
      for (let p = 0; p < 65536; p += 3) v.add(p);
    });
    time("remove", () => {
      for (let p = 0; p < 65536; p += 9) v.remove(p);
    });
    time("ranges", () => {
      q.addRange(250, 60000);
      q.removeRange(7000, 9980);
    });
    time("sets", () => {
      for (const [a, b] of [
        ["or", "union"],
        ["and", "intersection"],
        ["andNot", "difference"],
      ])
        (pack ? v[b](q) : R[a](v, q)).dispose?.();
    });
    const data = time("encode", () => (pack ? v.toBytes() : v.serialize(true)));
    const w = time("checkedDecode", () => (pack ? R.fromBytes(data, 65536) : decode(R, data)));
    bytes = data.length;
    cardinality = pack ? w.count() : w.size;
    for (const r of [q, v, w]) r.dispose?.();
  }
  console.log(
    JSON.stringify({
      kind,
      rounds: 50,
      bytes,
      cardinality,
      initMs,
      times,
      peakRSS: process.resourceUsage().maxRSS * 1024,
      externalDelta: process.memoryUsage().external - base.external,
    }),
  );
}
