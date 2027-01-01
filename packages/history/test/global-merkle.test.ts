import { expect, it, vi } from "vitest";
import { computeMerkleRoot, createVerificationPolicy, encodeHistoricalArchive, resolveExpectedCoverage, validateManifest } from "../src/index.js";
import {
  importHistoricalArchive,
  importArchiveBundle,
  reconstructGlobalMerkle as rebuild,
  type GlobalMerkleResult,
  type SavedGlobalFrontier,
} from "../src/reconstructionApi.js";
import { archive, bundle, records, tree } from "./bundle-fixture.js";
import { fixture as paged } from "./page-fixture.js";
import { memory } from "./import-fixture.js";
import { manifest, range, scope } from "./coverage-fixture.js";
import { coordinated, signed } from "./global-merkle-fixture.js";

it.each([1, 2, 3, 5, 10, 13, 10000])("reproduces the independent THMR root from %i uneven partitions", async (count) => {
  const f = await coordinated({ count });
  const result = await rebuild(f.source, f.pins);
  expect(result).toMatchObject({
    status: "verified",
    archiveIntegrity: "matched",
    root: f.pins.expectedRoot,
    readyRecords: 13n,
    remainingRecords: 0n,
    missingRecords: 0n,
  });
  expect(f.reads.map(([, position]) => position)).toEqual(signed.map((_, i) => BigInt(i)));
  expect(f.reads.map(([id]) => id)).toEqual(f.reads.map(([id]) => id).sort((a, b) => a - b));
  expect(result.checkpoint.snapshot.root).toEqual(f.pins.expectedRoot);
});
it.each(["reverse", "forward", "even"])("worker completion in %s order preserves progress and root", async (order) => {
  const a = await coordinated({ count: 6, order }),
    b = await coordinated({ count: 6, order: "forward" });
  expect(await rebuild(a.source, a.pins)).toEqual(await rebuild(b.source, b.pins));
});
it.each([1, 2, 3, 5, 12, 13])("restores batch size %i at every frontier and finishes identically", async (size) => {
  const f = await coordinated({ batchSize: size });
  const pins = { ...f.pins, verificationLimits: { maxBatchRecords: size } };
  const ref = await rebuild(f.source, pins);
  let resume: SavedGlobalFrontier | undefined;
  let generation = 0n;
  let run: GlobalMerkleResult;
  do {
    run = await rebuild(f.source, pins, { maxBatches: 1, ...(resume ? { resume } : {}) });
    expect(run.checkpoint.previousDigest).toBe(resume?.digest ?? null);
    expect(run.checkpoint.generation).toBe(++generation);
    if (run.status === "paused") {
      expect(run.root).toBeNull();
      expect(run).not.toHaveProperty("archiveIntegrity");
      expect(run.checkpoint.nextLeafIndex).toBe(generation * BigInt(size));
    }
    resume = { digest: run.checkpoint.digest, bytes: run.bytes };
  } while (run.status === "paused");
  expect(run).toEqual(ref);
  const write = vi.fn();
  expect(await rebuild(f.source, pins, { resume, onCheckpoint: write })).toEqual(ref);
  expect(write).not.toHaveBeenCalled();
});
it.each(["none", "prefix-rle"] as const)("checks a published %s archive independently of partition readiness", async (compression) => {
  const f = await coordinated({ records, count: 5 });
  const { store } = memory();
  await importHistoricalArchive(
    {
      seekable: false,
      openPart: () =>
        archive(
          records.map((_, i) => i),
          compression,
        ),
    },
    f.pins.expectedRoot,
    tree,
    store,
  );
  const source = { archive: store, coverage: tree.coverage };
  const result = await rebuild(source, f.pins);
  expect(result).toMatchObject({ status: "reconstructed", readyRecords: 0n, remainingRecords: 8n, root: f.pins.expectedRoot });
  const { progressDigest, partitions } = f.source;
  expect(await rebuild({ ...source, progressDigest, partitions }, f.pins)).toMatchObject({ status: "verified", readyRecords: 8n, root: f.pins.expectedRoot });
  const step = await rebuild(source, { ...f.pins, verificationLimits: { maxBatchRecords: 3 } }, { maxBatches: 1 });
  expect((await rebuild(source, f.pins, { resume: { bytes: step.bytes, digest: step.checkpoint.digest } })).root).toEqual(result.root);
});
it.each([false, true])("replays a sparse mixed-codec bundle without renumbering gaps (paged=%s)", async (pages) => {
  const groups = [[1, 2], [4], [6, 7]];
  const b = await bundle(["none", "prefix-rle", "none"], pages, groups);
  const { store } = memory();
  await importArchiveBundle(b.source, b.options, store);
  const f = await coordinated({ records, ids: groups.flat(), count: 6 });
  const coverage = pages ? (await (await paged(manifest(records), { pageSize: 2 })).open()).coverage : tree.coverage;
  const { progressDigest, partitions } = f.source;
  const result = await rebuild({ coverage, archive: store, progressDigest, partitions }, { ...b.options, policy: f.pins.policy });
  expect(result).toMatchObject({
    status: "reconstructed",
    root: b.options.expectedRoot,
    retrievedRecords: 5n,
    readyRecords: 5n,
    missingRecords: 3n,
    remainingRecords: 3n,
  });
  expect(result.checkpoint.lastPosition).toBe(7n);
  expect(result.checkpoint.nextLeafIndex).toBe(5n);
});
it.each([1, 2, 5])("checks paged positions across page size %i", async (pageSize) => {
  const f = await coordinated();
  const { coverage } = await (await paged(manifest(signed), { pageSize })).open();
  expect(await rebuild({ ...f.source, coverage }, f.pins)).toEqual(await rebuild(f.source, f.pins));
});
it.each([0, 1])("uses actual frame sizes when batch and record caps coincide, with %i spare byte", async (extra) => {
  const f = await coordinated();
  const size = f.frames[0]!.length;
  const cap = size * 3 + extra;
  const pins = { ...f.pins, verificationLimits: { maxRecordBytes: cap, maxBatchBytes: cap, maxIdentifierBytes: 128 } };
  const step = await rebuild(f.source, pins, { maxBatches: 1 });
  expect(step).toMatchObject({ status: "paused", checkpoint: { nextLeafIndex: 3n, lastPosition: 2n } });
  const done = await rebuild(f.source, pins, { resume: { bytes: step.bytes, digest: step.checkpoint.digest } });
  expect(done.root).toEqual(f.pins.expectedRoot);
  expect(done.checkpoint.generation).toBe(5n);
});
it("distinguishes a verified empty window from an empty subset", async () => {
  const full = await coordinated({ records: [] });
  const partial = await coordinated({ ids: [] });
  expect(await rebuild(full.source, full.pins)).toMatchObject({ status: "verified", expectedRecords: 0n, readyRecords: 0n });
  expect(await rebuild(partial.source, partial.pins)).toMatchObject({ status: "reconstructed", expectedRecords: 13n, remainingRecords: 13n, readyRecords: 0n });
});
it("preserves an unknown total for a matching indexed prefix", async () => {
  const window = { ...scope, endSlotExclusive: 12n };
  const coverage = resolveExpectedCoverage(
    validateManifest({
      schemaVersion: 1,
      manifestRef: "fixture",
      scope: window,
      expectedRecords: null,
      ranges: [range(10, "available", 2n, signed.slice(0, 2)), { status: "unknown", startSlot: 11n, endSlotExclusive: 12n }],
    }),
    () => true,
  );
  const opts = { scope: window, coverage, treeId: "partial" };
  const data = signed.slice(0, 2),
    root = await computeMerkleRoot(data, opts);
  const { store } = memory();
  const result = await importHistoricalArchive({ seekable: false, openPart: () => encodeHistoricalArchive(data, opts) }, root, opts, store);
  const pins = {
    schemaVersion: 1 as const,
    policy: createVerificationPolicy(window),
    expectedRoot: root,
    manifestDigest: result.checkpoint.manifestDigest,
    catalogDigest: null,
  };
  expect(await rebuild({ archive: store, coverage }, pins)).toMatchObject({
    status: "reconstructed",
    root,
    expectedRecords: null,
    remainingRecords: null,
    readyRecords: 0n,
  });
});
