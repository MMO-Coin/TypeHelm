import { expect, it } from "vitest";
import { createVerificationPolicy, computeMerkleRoot, encodeHistoricalArchive, resolveExpectedCoverage } from "../src/index.js";
import { importHistoricalArchive, sealImportWindow, reconstructGlobalMerkle } from "../src/reconstructionApi.js";
import { memory } from "./import-fixture.js";
import { scope, row, manifest, error } from "./coverage-fixture.js";
const records = Array.from({ length: 100 }, (_, i) => row(i)),
  coverage = resolveExpectedCoverage(manifest(records), () => true);
const options = { treeId: "bounded", scope, coverage, limits: { maxBatchRecords: 1 } };
const root = await computeMerkleRoot(records, options);
const chunks: Uint8Array[] = [];
for await (const chunk of encodeHistoricalArchive(records, { ...options, compression: "prefix-rle" })) chunks.push(chunk);
const data = Buffer.concat(chunks);
function fixture() {
  const saved = memory(),
    offsets: bigint[] = [],
    reads: bigint[] = [];
  const source = {
    seekable: true as const,
    openPart(_n: number, offset: bigint) {
      offsets.push(offset);
      return data.subarray(Number(offset));
    },
  };
  const store = {
    ...saved.store,
    readFrame(i: bigint, n: number) {
      reads.push(i);
      return saved.store.readFrame(i, n);
    },
  };
  return {
    ...saved,
    offsets,
    reads,
    store,
    run: (maxBatches?: number, immutableWindow?: Awaited<ReturnType<typeof sealImportWindow>>) =>
      importHistoricalArchive(source, root, options, store, { ...(maxBatches ? { maxBatches } : {}), ...(immutableWindow ? { immutableWindow } : {}) }),
  };
}
it.each([10, 50, 90, 99])("seeks directly at %i percent and checks only the window and suffix", async (n) => {
  const f = fixture(),
    a = await f.run(n),
    pin = await sealImportWindow(f.store, a.checkpoint.digest, 1, options.limits);
  f.offsets.length = f.reads.length = 0;
  const b = await f.run(undefined, pin);
  expect(b.status).toBe("published");
  expect(f.offsets).toEqual([a.checkpoint.nextByteOffset]);
  expect(f.reads[0]).toBe(BigInt(n - 1));
  expect(f.reads.length).toBeLessThanOrEqual(102 - n);
  expect((await f.run()).checkpoint.digest).toBe(b.checkpoint.digest);
  expect(f.frames.length).toBe(100);
});
it("rejects changed seals, missing ordinals, corruption and replay", async () => {
  const f = fixture(),
    a = await f.run(50),
    pin = await sealImportWindow(f.store, a.checkpoint.digest, 1, options.limits);
  for (const key of ["checkpointDigest", "windowDigest"])
    await expect(f.run(1, { ...pin, [key]: "0".repeat(64) })).rejects.toThrowError(error("STALE_CHECKPOINT"));
  const last = f.frames.pop()!;
  await expect(f.run(1, pin)).rejects.toThrow();
  f.frames.push(last);
  f.frames[49]![0] = f.frames[49]![0]! ^ 1;
  await expect(f.run(1, pin)).rejects.toThrow();
  f.frames[49]![0] = f.frames[49]![0]! ^ 1;
  await f.run(1, pin);
  await expect(f.run(1, pin)).rejects.toThrow();
  f.frames[0]![0] = f.frames[0]![0]! ^ 1;
  await expect(f.run()).rejects.toThrow();
});
it("restores a pinned immutable publication without scanning the prefix", async () => {
  const f = fixture();
  await f.run();
  const source = { archive: f.store, coverage };
  const pins = {
    schemaVersion: 1 as const,
    expectedRoot: root,
    manifestDigest: f.batches[0]!.checkpoint.manifestDigest,
    catalogDigest: null,
    policy: createVerificationPolicy(scope),
    verificationLimits: options.limits,
  };
  const a = await reconstructGlobalMerkle(source, pins, { maxBatches: 99 });
  f.reads.length = 0;
  const b = await reconstructGlobalMerkle(source, pins, { resume: { bytes: a.bytes, digest: a.checkpoint.digest }, immutableArchive: true });
  expect(b.root).toEqual(root);
  expect(f.reads.every((i) => i >= 99n)).toBe(true);
});
