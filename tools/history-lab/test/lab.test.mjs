import assert from "node:assert/strict";
import test from "node:test";
import { decode, load } from "../src/portableRoaring.mjs";
import { zstd } from "../src/zstd.mjs";
import { wrapTransport, unwrapTransport } from "../../../packages/history/dist/transportEnvelope.js";
const [N, W, P] = await Promise.all(["native", "wasm", "packed"].map(load));
for (const n of [0, 1, 4095, 4096, 4097, 65536])
  test("portable cardinality " + n, () => {
    for (const [A, B] of [
      [N, W],
      [W, N],
    ]) {
      const a = new A(),
        p = new P();
      for (let i = 0; i < n; i++) {
        let v = (i * 17) % 65536;
        a.add(v);
        p.add(v);
      }
      if (n) a.add(0);
      const b = decode(B, a.serialize(true));
      assert.equal(b.size, n);
      assert.deepEqual(Array.from(b.toArray()), Array.from(p.iterate()));
      const q = new B();
      q.addRange(10, 3000);
      q.removeRange(13, 15);
      const t = new P();
      t.addRange(10, 3000);
      t.removeRange(13, 15);
      for (const [op, method] of [
        ["or", "union"],
        ["and", "intersection"],
        ["andNot", "difference"],
      ]) {
        const result = B[op](b, q);
        assert.deepEqual(Array.from(result.toArray()), Array.from(p[method](t).iterate()));
        result.dispose?.();
      }
      for (const x of [a, b, q]) x.dispose?.();
    }
  });
test("reject bad cookies, tail bits, invalid runs, overlap and extra bytes", () => {
  const r = new N();
  r.addRange(0, 100);
  r.addRange(200, 300);
  r.runOptimize();
  const buf = Buffer.from(r.serialize(true));
  assert.equal(buf[0], 59);
  const bad = (i, n) => {
    const b = Buffer.from(buf);
    b.writeUInt16LE(n, i);
    return b;
  };
  for (const input of [bad(0, 0), bad(2, 1), bad(13, 65535), bad(15, 20), buf.subarray(0, -1), Buffer.concat([buf, Buffer.of(1)])])
    assert.throws(() => decode(W, input));
  assert.throws(() => decode(W, buf, 299));
  const v = decode(W, buf, 300);
  assert.equal(v.size, 200);
  v.dispose();
});
test("zstd bounds and integrity", { skip: !zstd }, async () => {
  const limits = { maxInputBytes: 100000, maxOutputBytes: 500000, windowLog: 20, maxRatio: 1024 };
  const data = Buffer.alloc(200000);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const b = await wrapTransport(data, limits, zstd);
  assert.deepEqual(await unwrapTransport(b, limits, zstd), data);
  for (const opts of [{ maxRatio: 1 }, { windowLog: 10 }, { maxOutputBytes: 1000 }]) await assert.rejects(unwrapTransport(b, { ...limits, ...opts }, zstd));
  b[15] ^= 1;
  await assert.rejects(unwrapTransport(b, limits, zstd));
  await assert.rejects(unwrapTransport(b, limits));
});
