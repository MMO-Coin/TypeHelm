import { expect, it } from "vitest";
import { computeMerkleRoot, resolveExpectedCoverage, validateManifest } from "../src/index.js";
import { createCoverage, getCoverageSummary } from "../src/coverage.js";
import {
  computeManifestDigest,
  openManifestDirectory,
  openPagedManifest,
  resolveRecordIdentity,
  resolveRecordPosition,
  writeManifestDirectory,
  writePagedManifest,
} from "../src/reconstructionApi.js";
import { createPagedRecoverySession, resumePagedRecovery, createRecoverySession, resumeRecovery, createMemoryCoverageStore } from "../src/recoveryApi.js";
import { at, error, manifest, range, row, scope } from "./coverage-fixture.js";
import { pagedFixture } from "./paged-fixture.js";

it.each([
  [1, 2],
  [3, 3],
  [8, 8],
  [64, 4],
])("matches P2 and THMR with identity pages of %i and fan-out %i", async (pageSize, fanout) => {
  const rows = Array.from({ length: 67 }, (_, i) => row(i)),
    snapshot = manifest(rows);
  const objects = new Map<string, Uint8Array>();
  const write = (key: string, data: Uint8Array) => {
    objects.set(key, data);
  };
  const old = await writePagedManifest(snapshot, write, { pageSize: 6 });
  const packed = await writeManifestDirectory(snapshot, write, { pageSize, fanout });
  expect(packed.manifestDigest).toBe(old.manifestDigest);
  expect(packed.manifestDigest).toBe(await computeManifestDigest(snapshot));
  const { coverage, stats } = await openPagedManifest(packed.index, packed.indexSha256, (key) => objects.get(key) ?? null, {
    limits: { maxActiveManifestPages: 1 },
  });
  const tree = { treeId: "equivalent", scope };
  const root = await computeMerkleRoot(rows, { ...tree, coverage: resolveExpectedCoverage(snapshot, () => true) });
  expect(await computeMerkleRoot(rows, { ...tree, coverage })).toEqual(root);
  await Promise.all(
    [0, 1, 2, 7, 8, 33, 63, 64, 66].map(async (i) => {
      const position = at(BigInt(i));
      const key = await resolveRecordIdentity(coverage, position);
      expect(key).toEqual(rows[i]!.identity);
      expect(await resolveRecordPosition(coverage, key)).toEqual(position);
    }),
  );
  expect(stats()).toEqual({ activePages: 1, loadingPages: 0 });
});

it("preserves logical range boundaries when a range spans multiple block pages", async () => {
  const blocks = Array.from({ length: 13 }, (_, i) => range(10 + i, "missing", BigInt(i + 1)).blocks[0]!);
  const input = { schemaVersion: 1, manifestRef: "fixture", scope: { ...scope, endSlotExclusive: 23n }, expectedRecords: 91n };
  const logical = validateManifest({ ...input, ranges: [{ status: "missing", evidenceRef: "block", startSlot: 10n, endSlotExclusive: 23n, blocks }] });
  const split = validateManifest({ ...input, ranges: blocks.map((b, i) => range(10 + i, "missing", b.expectedRecords)) });
  const digest = await computeManifestDigest(logical);
  expect(await computeManifestDigest(split)).not.toBe(digest);
  for (const blockPageSize of [1, 2, 5, 13]) {
    const objects = new Map<string, Uint8Array>();
    const packed = await writeManifestDirectory(
      logical,
      (k, b) => {
        objects.set(k, b);
      },
      { blockPageSize, fanout: 2 },
    );
    const result = await openManifestDirectory(packed.index, packed.indexSha256, (k) => objects.get(k) ?? null);
    expect(result.manifestDigest).toBe(digest);
    expect((await result.blockAt(22n)).start).toBe(78n);
    expect(getCoverageSummary(createCoverage(result.coverage))).toEqual(getCoverageSummary(createCoverage(resolveExpectedCoverage(logical, () => true))));
    await expect(resolveRecordIdentity(result.coverage, at(90n))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  }
});

it("recovers P1 and H3.3 findings under an equivalent directory", async () => {
  const { records, options, expected } = pagedFixture(4);
  const objects = new Map<string, Uint8Array>();
  const packed = await writeManifestDirectory(
    manifest(records),
    (k, b) => {
      objects.set(k, b);
    },
    { pageSize: 1 },
  );
  const { coverage } = await openManifestDirectory(packed.index, packed.indexSha256, (k) => objects.get(k) ?? null);
  const a = await createPagedRecoverySession(expected, options);
  await a.processBatch([records[0]!]);
  const saved = await a.commitProgress();
  const b = await resumePagedRecovery(coverage, options, saved.digest);
  expect((await b.getCoverageStatus(at(0n))).dependency).toBe("ready");
  expect((await b.getCoverageStatus(at(3n))).record).toBe("missing");
  await b.processBatch(records);
  const next = await b.commitProgress();
  expect((await resumePagedRecovery(expected, options, next.digest)).getRecoverySummary().complete).toBe(true);
  const legacy = { ...options, store: createMemoryCoverageStore() };
  const c = await createRecoverySession(coverage, legacy);
  await c.processBatch(records);
  const head = await c.commitProgress();
  const d = await resumeRecovery(coverage, legacy, (h) => h.digest === head.digest);
  expect(await d.commitProgress()).toEqual(head);
});
