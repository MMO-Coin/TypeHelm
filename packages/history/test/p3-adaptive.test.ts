import { expect, it } from "vitest";
import { coverageCost, CoveragePartitions, PackedBitmap, type SegmentSnapshot } from "../src/coverage.js";
import { computeMerkleRoot, HistoryError, verifyHistoricalArchive } from "../src/index.js";
import { compressionProfile, encodeAdaptiveArchive, runOrderedPipeline, wrapTransport, unwrapTransport } from "../src/recoveryApi.js";
import { countedWindow, row, scope, error } from "./coverage-fixture.js";
it("selects bounded payloads and validates partial segments", () => {
  const b = new PackedBitmap(65535);
  expect(coverageCost(b).persistent).toBe("empty");
  b.add(3);
  expect(coverageCost(b).persistent).toBe("sparse");
  b.addRange(20, 20000);
  expect(coverageCost(b).persistent).toBe("interval");
  expect(coverageCost(b).bytes.interval).toBe(
    1 +
      JSON.stringify([
        ["3", "4"],
        ["20", "20000"],
      ]).length,
  );
  expect(coverageCost(b, 1).persistent).toBe("bitmap");
  expect(() => coverageCost(b, 1, "interval", 16)).toThrowError(error("LIMIT_EXCEEDED"));
  expect(() => b.add(65535)).toThrow();
});
it("retains a close live encoding while storing the same canonical representation across transitions", async () => {
  let saved: SegmentSnapshot | null = null;
  const cache = new CoveragePartitions(countedWindow(65536n), 1, {
    store: {
      load: () => saved,
      commit(s) {
        saved = s;
        return "committed";
      },
    },
  });
  const bits = new PackedBitmap();
  let cur = await cache.read(0, 0n);
  for (let i = 0; i < 5000; i++) bits.add(2 * i);
  cur = cache.update(cur, bits, "adaptive");
  for (let i = 4000; i < 5000; i++) bits.remove(2 * i);
  cur = cache.update(cur, bits, "adaptive");
  expect(cur.representation).toBe("bitmap");
  await cache.commit(cur);
  expect(saved).toMatchObject({ representation: "sparse", generation: cur.generation });
  let seed = 3981;
  for (let i = 0; i < 40; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const start = seed % 64000;
    if (i % 3) bits.addRange(start, start + 1500);
    else bits.removeRange(start, start + 1500);
    cur = cache.update(cur, bits, "adaptive");
    expect(Buffer.compare(cur.toBitmap().toBytes(), bits.toBytes())).toBe(0);
  }
});
it("selects compression by exact bytes while preserving the tree", async () => {
  const records = [row(0), row(1), row(2)];
  const o = { scope, treeId: "adaptive" };
  expect(compressionProfile([Uint8Array.from({ length: 200 }, (_, i) => i)], o).compression).toBe("none");
  expect(compressionProfile(records, o).compression).toBe("prefix-rle");
  expect(compressionProfile(records, { ...o, maxExpansionRatio: 1 }).compression).toBe("none");
  expect(() => compressionProfile(records, { ...o, limits: { maxBatchRecords: 2 } })).toThrow();
  const encode = async () => {
    const parts = [];
    for await (const p of encodeAdaptiveArchive(records, o)) parts.push(p);
    return Buffer.concat(parts);
  };
  const a = await encode();
  expect(a).toEqual(await encode());
  const root = await computeMerkleRoot(records, o);
  expect((await verifyHistoricalArchive(a, root, o)).root).toEqual(root);
  await expect(verifyHistoricalArchive(a.subarray(0, -1), root, o)).rejects.toThrow();
});
it("bounds transport before decoding and validates bytes afterwards", async () => {
  const opts = { windowLog: 16, maxInputBytes: 300, maxOutputBytes: 200, maxRatio: 64 };
  let calls = 0;
  const codec = {
    compress: (b: Uint8Array) => b,
    decompress(b: Uint8Array) {
      calls++;
      return b;
    },
  };
  const data = await wrapTransport(Uint8Array.of(1, 2), opts, codec);
  await expect(unwrapTransport(data, opts)).rejects.toThrow();
  await expect(unwrapTransport(data.subarray(0, -1), opts, codec)).rejects.toThrow();
  expect(calls).toBe(0);
  data[46] = 3;
  await expect(unwrapTransport(data, opts, codec)).rejects.toThrow();
  expect(calls).toBe(1);
});
it("preserves order, retries only outages and funds the slow consumer", async () => {
  let produced = 0,
    published = 0;
  function* jobs() {
    while (produced < 500) {
      expect(produced - published).toBeLessThan(2);
      yield produced++;
    }
  }
  const result = await runOrderedPipeline(jobs(), {
    reservationBytes: 4 << 20,
    limits: { maxConcurrency: 5 },
    retries: 1,
    async prepare(i, _s, n) {
      if (!n && i === 1) throw new HistoryError("PROVIDER_UNAVAILABLE", "temporary");
      if (i === 0) await new Promise((r) => setTimeout(r, 5));
      return i;
    },
    async publish(i) {
      if (i % 100 === 0) await new Promise((r) => setTimeout(r, 2));
      expect(i).toBe(published++);
    },
  });
  expect(result).toEqual({ published: 500, peakBytes: 8 << 20 });
});
it("cancels queued work on failed publication and never retries a conflict", async () => {
  const calls: number[] = [],
    published: number[] = [];
  await expect(
    runOrderedPipeline([1, 2, 3], {
      reservationBytes: 4096,
      retries: 4,
      async prepare(n, signal) {
        calls.push(n);
        if (n === 2) await new Promise<void>((resolve) => signal.addEventListener?.("abort", resolve));
        return n;
      },
      async publish(n) {
        published.push(n);
        throw Error("disk full");
      },
    }),
  ).rejects.toThrow("disk full");
  expect(calls).toEqual([1, 2]);
  expect(published).toEqual([1]);
});
it("drains failures without publishing a suffix", async () => {
  const ids: number[] = [],
    c = new AbortController();
  const opt = {
    reservationBytes: 8,
    abortSignal: c.signal,
    async prepare(i: number) {
      if (i === 1) throw Error("conflict");
      return i;
    },
    async publish(i: number) {
      ids.push(i);
    },
  };
  await expect(runOrderedPipeline([0, 1, 2], opt)).rejects.toThrow("conflict");
  expect(ids).toEqual([0]);
  await expect(runOrderedPipeline([0], { ...opt, reservationBytes: 9 << 20 })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  c.abort();
  await expect(runOrderedPipeline([0], opt)).rejects.toThrowError(error("ABORTED"));
});
