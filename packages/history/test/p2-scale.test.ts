import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  computeMerkleRoot,
  createVerificationPolicy,
  encodeHistoricalArchive,
  encodeHistoricalRecord,
  resolveExpectedCoverage,
  validateManifest,
  type HistoricalStreamInput,
} from "../src/index.js";
import { createFilesystemCoverageStore } from "../src/adapters/filesystem.js";
import { CoveragePartitions, PackedBitmap, type SegmentSnapshot, type SegmentStore } from "../src/coverage.js";
import { createMemoryCoverageStore, createRecoverySession, resumeRecovery } from "../src/recoveryApi.js";
import {
  compareReconstructionReceipts,
  computeManifestDigest,
  createArchiveCatalog,
  createReconstructionCoordinator,
  encodeCoverageManifest,
  encodeReconstructionReceipt,
  exportReconstructionReceipt,
  importArchiveBundle,
  reconstructGlobalMerkle,
  resolveRecordIdentity,
  resumeReconstruction,
  type ReconstructionOptions,
} from "../src/reconstructionApi.js";
import { absent, batchSize, signedWindow, verified, width } from "./signed-window-fixture.js";
import { at, range, row, scope } from "./coverage-fixture.js";
import { fixture as pages } from "./page-fixture.js";
import { memory } from "./import-fixture.js";

it("A and C • two fresh observers reproduce the pinned 10,000-record root across codecs, layouts and five restarts", { timeout: 300000 }, async () => {
  const w = signedWindow(1);
  const tree = { treeId: "p2", scope: w.manifest.scope, coverage: w.expected, limits: w.limits };
  const expectedRoot = await computeMerkleRoot(w.rows(), tree);
  const manifestDigest = await computeManifestDigest(w.manifest);
  const policy = createVerificationPolicy(tree.scope);
  async function observe(compression: "none" | "prefix-rle", partitionCount: number, size: number) {
    const reverse = compression === "prefix-rle";
    const limits = { ...w.limits, maxBatchRecords: size };
    const files = new Map([["manifest.json", encodeCoverageManifest(w.manifest)]]);
    // Each part is regenerated on demand. No producer checkpoint or finding is shared.
    const source = {
      seekable: false as const,
      readFile: (path: string) => files.get(path) ?? null,
      openPart: (part: number) => encodeHistoricalArchive(w.rows(part * 5000, (part + 1) * 5000), { ...tree, compression }),
    };
    const catalog = await createArchiveCatalog(source, {
      treeId: tree.treeId,
      manifestKind: "inline",
      partCount: 2,
      verificationLimits: limits,
      limits: { maxCatalogBytes: 8 * 1024 * 1024 },
    });
    files.set("catalog.json", catalog.bytes);
    const pins: ReconstructionOptions = {
      schemaVersion: 1,
      policy,
      expectedRoot,
      manifestDigest,
      catalogDigest: catalog.catalogDigest,
      verificationLimits: limits,
      limits: { maxCatalogBytes: 8 * 1024 * 1024 },
    };
    const archive = memory();
    expect(await importArchiveBundle(source, pins, archive.store)).toMatchObject({ status: "published", root: expectedRoot });
    const frames = archive.visible();
    expect(frames).toHaveLength(width);
    const coverage = resolveExpectedCoverage(w.manifest, (m) => m === w.manifest);
    const providerSet = w.providers();
    const observations = await providerSet.readSlot(tree.scope.startSlot);
    const partitions = { partitionCount, batchSize: size, policy, store: createMemoryCoverageStore(), providerSet, evidenceRef: compression };
    let c = await createReconstructionCoordinator(coverage, partitions);
    let restarts = 0,
      checked = 0;
    try {
      const partSize = width / partitionCount;
      for (let n = 0; n < partitionCount; n++) {
        const id = reverse ? partitionCount - 1 - n : n;
        for (let start = id * partSize; start < (id + 1) * partSize; start += size) {
          const inputs = frames.slice(start, Math.min(start + size, (id + 1) * partSize)).map((record, i) => {
            const position = start + i;
            if (Buffer.compare(record, encodeHistoricalRecord(w.record(position))) !== 0) throw Error("Changed frame at " + position);
            return { record, observations, position: { manifestRef: w.manifest.manifestRef, position: BigInt(position) } };
          });
          checked += verified(await c.processPartition(id, reverse ? inputs.reverse() : inputs));
        }
        if (reverse && (n + 1) % 19 === 0) {
          const saved = await c.commitReconstructionProgress();
          c.close();
          c = await resumeReconstruction(coverage, partitions, saved.digest);
          expect(c.getGlobalCoverage()).toEqual(saved.coverage);
          restarts++;
        }
      }
      expect([checked, restarts]).toEqual([width, reverse ? 5 : 0]);
      const progress = await c.commitReconstructionProgress();
      expect(progress.coverage).toMatchObject({ complete: true, readyRecords: 10000n, missingRecords: 0n });
      const evidence = { coverage, partitions, archive: archive.store, progressDigest: progress.digest };
      const receipt = await exportReconstructionReceipt(evidence, pins, { observerRef: compression, evidenceRef: compression });
      expect(receipt.summary).toMatchObject({ status: "verified", root: expectedRoot, expectedRecords: 10000n, readyRecords: 10000n });
      return encodeReconstructionReceipt(receipt);
    } finally {
      c.close();
    }
  }
  const a = await observe("none", 10, 100);
  const b = await observe("prefix-rle", 100, 500);
  expect(await compareReconstructionReceipts([a, b])).toMatchObject({ status: "matched", rootsMatch: true, coverageCountsMatch: true });
});

it("B • restores 90,000 P1 findings from disk, fills exactly 10,000 gaps and reproduces the full root", { timeout: 420000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "p2-gaps-"));
  try {
    const w = signedWindow(10);
    const tree = { treeId: "p2-gaps", scope: w.manifest.scope, coverage: w.expected, limits: w.limits };
    const expectedRoot = await computeMerkleRoot(w.rows(), tree);
    const heads: string[] = [];
    const store = createFilesystemCoverageStore(dir);
    for (let id = 0; id < 10; id++) {
      const session = await createRecoverySession(w.expected, { ...w.options(id), store });
      try {
        const input = await w.inputs(id);
        let batch: HistoricalStreamInput[] = [];
        for (let i = 0; i < width; i++) {
          if (!absent(id * width + i)) batch.push(input(i));
          if (batch.length === batchSize) {
            verified(await session.processBatch(batch));
            batch = [];
          }
        }
        expect(batch).toHaveLength(0);
        heads.push((await session.commitProgress()).digest);
      } finally {
        session.close();
      }
    }
    const partitions = {
      partitionCount: 10,
      batchSize,
      providerSet: w.options(0).providerSet,
      evidenceRef: "signed-blocks",
      store: createFilesystemCoverageStore(dir),
    };
    const restore = () =>
      resumeReconstruction(w.expected, partitions, (s) => s.heads.length === 10 && s.heads.every((h, i) => h.partitionId === i && h.digest === heads[i]));
    const incomplete = await restore();
    expect(incomplete.getGlobalCoverage()).toMatchObject({ complete: false, readyRecords: 90000n, missingRecords: 10000n, remainingRecords: 10000n });
    incomplete.close();
    let repaired = 0;
    for (let id = 0; id < 10; id++) {
      const session = await resumeRecovery(w.expected, { ...partitions, partitionId: id }, (h) => h.digest === heads[id]);
      try {
        const input = await w.inputs(id);
        const gaps: number[] = [];
        for (const range of session.listMissingRanges()) for (let p = range.start; p < range.endExclusive; p++) gaps.push(Number(p));
        expect(gaps).toHaveLength(1000);
        expect(gaps.every(absent)).toBe(true);
        for (let i = 0; i < gaps.length; i += batchSize)
          repaired += verified(await session.processBatch(gaps.slice(i, i + batchSize).map((p) => input(p - id * width))));
        const next = await session.commitProgress();
        expect(next.previousDigest).toBe(heads[id]);
        heads[id] = next.digest;
      } finally {
        session.close();
      }
    }
    expect(repaired).toBe(10000);
    const restored = await restore();
    const progress = await restored.commitReconstructionProgress();
    restored.close();
    expect(progress.coverage).toMatchObject({ complete: true, readyRecords: 100000n, remainingRecords: 0n });
    let reads = 0;
    const result = await reconstructGlobalMerkle(
      {
        coverage: w.expected,
        partitions,
        progressDigest: progress.digest,
        readPartitionFrame(id, p) {
          if (p !== BigInt(reads++) || id !== Math.floor(Number(p) / width)) throw Error("Out of order recovery");
          return encodeHistoricalRecord(w.record(Number(p)));
        },
      },
      {
        schemaVersion: 1,
        expectedRoot,
        policy: createVerificationPolicy(tree.scope),
        manifestDigest: progress.manifestDigest,
        catalogDigest: null,
        verificationLimits: w.limits,
      },
    );
    expect(reads).toBe(100000);
    expect(result).toMatchObject({ root: expectedRoot, status: "verified", readyRecords: 100000n });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("H • samples 300 million logical positions with a one-page cache and restores randomized partition checkpoints", async () => {
  const total = 300000000n;
  const rows = Array.from({ length: 8 }, (_, i) => row(i));
  const manifest = validateManifest({
    schemaVersion: 1,
    manifestRef: "fixture",
    scope: { ...scope, endSlotExclusive: 12n },
    expectedRecords: total,
    ranges: [range(10, "available", 8n, rows), range(11, "missing", total - 8n)],
  });
  const index = await pages(manifest, { pageSize: 2 });
  const paged = await index.open({ limits: { maxActiveManifestPages: 1 } });
  const snapshots = new Map<number, SegmentSnapshot>();
  const store: SegmentStore = {
    load: (a) => structuredClone(snapshots.get(a.partitionId) ?? null),
    commit(s, prior) {
      if ((snapshots.get(s.partitionId)?.generation ?? 0n) !== prior) return "conflict";
      snapshots.set(s.partitionId, structuredClone(s));
      return "committed";
    },
  };
  const layout = () => new CoveragePartitions(paged.coverage, 10000, { store, limits: { maxActivePartitions: 1, maxActiveSegments: 1 } });
  const writer = layout();
  let seed = 37;
  const pick = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const ids = new Set([0, 9999, ...Array.from({ length: 12 }, () => pick(10000))]);
  for (const id of ids) {
    const segment = await writer.read(id, 0n);
    expect(segment.validPositions).toBe(30000);
    const bits = new PackedBitmap(segment.validPositions);
    if (id % 2) bits.addRange(1, 30000);
    else bits.add(29999);
    await writer.commit(writer.update(segment, bits, id % 2 ? "bitmap" : "sparse"));
    expect(writer.stats()).toMatchObject({ activePartitions: 1, activeSegments: 1 });
  }
  const pending = [...ids];
  const reader = layout();
  while (pending.length) {
    const id = pending.splice(pick(pending.length), 1)[0]!;
    const tail = await reader.read(id, 0n);
    expect(tail.snapshot()).toEqual(snapshots.get(id));
    expect(tail.has(29999)).toBe(true);
    expect(tail.has(1)).toBe(Boolean(id % 2));
    expect(reader.locate(at(tail.startPosition + 29999n))).toMatchObject({ partitionId: id, offset: 29999 });
  }
  const partitions = {
    partitionCount: 10000,
    store: createMemoryCoverageStore(),
    policy: createVerificationPolicy(manifest.scope, { requireInclusion: false, requireExecutionEvidence: false, requireIndependentEvidence: false }),
    evidenceRef: "large",
  };
  let c = await createReconstructionCoordinator(paged.coverage, partitions);
  const positions = rows.map((_, i) => i);
  while (positions.length) {
    const i = positions.splice(pick(positions.length), 1)[0]!;
    expect(await resolveRecordIdentity(paged.coverage, at(BigInt(i)))).toEqual(rows[i]!.identity);
    await c.processPartition(0, [encodeHistoricalRecord(rows[i]!)]);
    expect(paged.stats().activePages).toBeLessThanOrEqual(1);
    if (positions.length === 4 || !positions.length) {
      const saved = await c.commitReconstructionProgress();
      c.close();
      c = await resumeReconstruction(paged.coverage, partitions, saved.digest);
      expect(c.getGlobalCoverage()).toEqual(saved.coverage);
    }
  }
  expect(c.getGlobalCoverage()).toMatchObject({ complete: false, readyRecords: 8n, remainingRecords: total - 8n, checkpointedPartitions: 1 });
  c.close();
});
