import { expect, it } from "vitest";
import { computeMerkleRoot, createHistoricalProviderSet, createVerificationPolicy, encodeHistoricalRecord, encodeHistoricalArchive } from "../src/index.js";
import { createMemoryCoverageStore } from "../src/recoveryApi.js";
import {
  comparePartitionSummaries as summaries,
  listReconstructionDifferences as list,
  createReconstructionCoordinator,
  exportReconstructionReceipt as issue,
  createReconstructionReceipt as create,
  importArchiveBundle,
  importHistoricalArchive,
  type ComparisonEvidence,
  type PartitionSummarySource,
} from "../src/reconstructionApi.js";
import { accepted, scope, error, reader } from "./coverage-fixture.js";
import { coordinated, signed } from "./global-merkle-fixture.js";
import { bundle, tree } from "./bundle-fixture.js";
import { memory } from "./import-fixture.js";

const label = { observerRef: "observer:a", evidenceRef: "local:a" };
const other = "a".repeat(64);
const mismatch = error("ARCHIVE_INTEGRITY_MISMATCH");
const changed = (ids: number[]) => signed.map((r, i) => (ids.includes(i) ? { ...r, executionMetadataBytes: Uint8Array.of(9) } : r));
async function observed(group: string, failure = -1, dispute = false) {
  const records = signed.slice(0, 4);
  const coverage = accepted(records);
  function provider(id: string, failed: number) {
    let index = 0;
    return reader(group + id, records, () => ({ err: index++ === failed ? "failed" : null }));
  }
  const providerSet = createHistoricalProviderSet(
    new Map([
      [provider("one", dispute ? -1 : failure), group + "-1"],
      [provider("two", failure), group + "-2"],
    ]),
  );
  const policy = createVerificationPolicy(scope);
  const partitions = { partitionCount: 1, policy, providerSet, store: createMemoryCoverageStore(), batchSize: 4, evidenceRef: "local:" + group };
  const c = await createReconstructionCoordinator(coverage, partitions);
  const observations = await providerSet.readSlot(10n);
  await c.processPartition(
    0,
    records.map((record) => ({ record, observations })),
  );
  const progress = await c.commitReconstructionProgress();
  const frames = records.map((r) => encodeHistoricalRecord(r));
  const source = { coverage, partitions, progressDigest: progress.digest, readPartitionFrame: (_: number, p: bigint) => frames[Number(p)] ?? null };
  const expectedRoot = await computeMerkleRoot(records, { treeId: "portable", scope, coverage });
  const pins = { schemaVersion: 1 as const, policy, expectedRoot, manifestDigest: progress.manifestDigest, catalogDigest: null };
  const receipt = await issue(source, pins, { observerRef: group, evidenceRef: partitions.evidenceRef });
  return { source, pins, receipt };
}

it("compares authenticated summaries without requesting original frames", async () => {
  const a = await coordinated({ count: 2 }),
    b = await coordinated({ count: 11, batchSize: 1 });
  function compact({ source, pins }: typeof a): ComparisonEvidence<PartitionSummarySource> {
    const { partitions, coverage, progressDigest } = source;
    return { source: { partitions, coverage, progressDigest }, pins };
  }
  expect(await summaries(compact(a), compact(b))).toMatchObject({
    basis: "partitions",
    status: "matched",
    localization: "positions",
    totalDifferences: 0n,
    truncated: false,
  });
  expect([...a.reads, ...b.reads]).toEqual([]);
});
it("checks both original streams even if receipts and roots agree", async () => {
  const a = await coordinated(),
    b = await coordinated({ count: 7 });
  const result = await list(a, b);
  expect(result).toMatchObject({ status: "matched", basis: "frames", differences: [], totalDifferences: 0n });
  for (const f of [a, b]) expect(f.reads.map(([, p]) => p)).toEqual(signed.map((_, i) => BigInt(i)));
});
it("declines to locate a disagreement from roots alone", async () => {
  const {
    pins: { expectedRoot: root },
  } = await coordinated();
  expect(await list(root, { ...root, hash: other })).toEqual({
    basis: "roots",
    status: "root-mismatch",
    localization: "insufficient-data",
    differences: [],
    totalDifferences: null,
    truncated: false,
  });
});
it("checks standalone archive bytes without mistaking leaf ordinals for manifest positions", async () => {
  async function standalone(records: typeof signed) {
    const settings = { treeId: "portable", scope };
    const expectedRoot = await computeMerkleRoot(records, settings);
    const state = memory();
    await importHistoricalArchive({ seekable: false, openPart: () => encodeHistoricalArchive(records, settings) }, expectedRoot, settings, state.store);
    const pins = { schemaVersion: 1 as const, policy: createVerificationPolicy(scope), expectedRoot, manifestDigest: null, catalogDigest: null };
    return { source: { archive: state.store }, pins, frames: state.frames };
  }
  const a = await standalone(signed),
    b = await standalone(changed([1]));
  expect(await list(a, b)).toMatchObject({ status: "root-mismatch", localization: "insufficient-data", totalDifferences: null, differences: [] });
  expect((await list(a, a)).status).toBe("insufficient-data");
  b.frames[1] = a.frames[1]!;
  await expect(list(a, b)).rejects.toThrowError(mismatch);
});
it("declines to invent differences from a portable receipt pair", async () => {
  const a = await coordinated(),
    b = await coordinated({ records: changed([2]) });
  const result = await list(await issue(a.source, a.pins, label), await issue(b.source, b.pins, label));
  expect(result).toMatchObject({ status: "root-mismatch", localization: "insufficient-data", totalDifferences: null, differences: [] });
});
it("localizes a substituted frame and maps the absolute position to both layouts", async () => {
  const a = await coordinated({ count: 2 }),
    b = await coordinated({ count: 5, records: changed([8]) });
  const partitions = await summaries(a, b);
  const frames = await list(a, b);
  expect(frames.differences).toEqual(partitions.differences);
  expect(frames).toMatchObject({
    status: "root-mismatch",
    totalDifferences: 1n,
    differences: [
      {
        position: 8n,
        reasons: ["record"],
        left: { address: { partitionId: 1, segmentIndex: 0n, offset: 1 } },
        right: { address: { partitionId: 2, segmentIndex: 0n, offset: 2 } },
      },
    ],
  });
  expect(frames.differences[0]!.left!.digest).not.toBe(frames.differences[0]!.right!.digest);
});
it("aligns equal-size sparse sets by absolute position and preserves later matches", async () => {
  const a = await coordinated({ ids: [0, 3, 5, 8, 11] }),
    b = await coordinated({ ids: [0, 4, 5, 7, 11] });
  const result = await list(a, b);
  expect(result.status).toBe("coverage-mismatch");
  expect(result.differences.map((d) => [d.position, !!d.left, !!d.right])).toEqual([
    [3n, true, false],
    [4n, false, true],
    [7n, false, true],
    [8n, true, false],
  ]);
  const reverse = await summaries(b, a);
  expect(reverse.differences).toEqual(result.differences.map(({ left, right, ...rest }) => ({ ...rest, left: right, right: left })));
});
it("handles a fully missing stream on either side", async () => {
  const a = await coordinated({ ids: [] }),
    b = await coordinated({ ids: [1, 12] });
  expect((await list(a, b)).differences.map((x) => x.position)).toEqual([1n, 12n]);
  expect((await list(b, a)).differences.map((x) => x.position)).toEqual([1n, 12n]);
  expect((await list(a, a)).status).toBe("incomplete");
});
it("distinguishes verified empty from matching incomplete histories", async () => {
  const empty = await coordinated({ records: [] });
  expect((await summaries(empty, empty)).status).toBe("matched");
  const blocked = await coordinated({ policy: createVerificationPolicy(scope) });
  expect((await summaries(blocked, blocked)).status).toBe("incomplete");
});
it("ignores independent provider group names when the authenticated results agree", async () => {
  const a = await observed("west"),
    b = await observed("east");
  expect(a.source.progressDigest).not.toBe(b.source.progressDigest);
  expect((await summaries(a, b)).status).toBe("matched");
  expect((await list(a, b)).status).toBe("matched");
});
it("finds one contradictory execution despite identical record hashes", async () => {
  const a = await observed("west"),
    b = await observed("east", 2);
  expect(a.pins.expectedRoot).toEqual(b.pins.expectedRoot);
  for (const result of [await summaries(a, b), await list(a, b)]) {
    expect(result).toMatchObject({
      status: "evidence-conflict",
      totalDifferences: 1n,
      differences: [{ position: 2n, reasons: ["readiness", "execution"], left: { execution: "successful" }, right: { execution: "failed" } }],
    });
  }
});
it("reports an existing dispute even if both observers retained it", async () => {
  const a = await observed("west", 1, true);
  const result = await list(a, a);
  expect(result).toMatchObject({ status: "evidence-conflict", differences: [{ position: 1n, reasons: ["disputed"] }] });
});
it("matches coverage in differently compressed, published archives without certifying execution", async () => {
  async function archive(codec: "none" | "prefix-rle") {
    const b = await bundle([codec, codec]);
    const { store } = memory();
    await importArchiveBundle(b.source, b.options, store);
    return { source: { archive: store, coverage: tree.coverage }, pins: b.options };
  }
  expect(await list(await archive("none"), await archive("prefix-rle"))).toMatchObject({ status: "incomplete", differences: [], totalDifferences: 0n });
});
it("refuses to compare incompatible policies before reading originals", async () => {
  const a = await coordinated(),
    b = await coordinated({ policy: createVerificationPolicy(scope) });
  expect(await list(a, b)).toMatchObject({ status: "different-policy", localization: "insufficient-data" });
  expect([...a.reads, ...b.reads]).toEqual([]);
});
it("refuses to align positions across different manifests", async () => {
  const a = await coordinated(),
    b = await coordinated({ records: signed.slice(0, 6) });
  expect(await summaries(a, b)).toMatchObject({ status: "different-manifest", totalDifferences: null });
});
it("caps the report, counts omitted differences and notices a late dispute", async () => {
  const a = await coordinated({ count: 1 }),
    b = await coordinated({ count: 1, records: changed([0, 1, 2, 3, 4]) });
  await b.c.processPartition(0, [{ ...signed[12]!, executionMetadataBytes: Uint8Array.of(1) }]);
  const progress = await b.c.commitReconstructionProgress();
  const right = { ...b, source: { ...b.source, progressDigest: progress.digest } };
  const result = await list(a, right, { maxDifferences: 2 });
  expect(result).toMatchObject({ status: "evidence-conflict", totalDifferences: 6n, truncated: true });
  expect(result.differences.map((x) => x.position)).toEqual([0n, 1n]);
  expect(b.reads.at(-1)).toEqual([0, 12n]);
  for (const item of [result, result.differences, result.differences[0], result.differences[0]?.left, result.differences[0]?.reasons])
    expect(Object.isFrozen(item)).toBe(true);
});
it("honors the tighter host output budget", async () => {
  const a = await coordinated(),
    b = await coordinated({ records: changed([1, 7, 10]) });
  const left = { ...a, pins: { ...a.pins, limits: { maxUnresolvedRanges: 1 } } };
  const result = await summaries(left, b, { maxDifferences: 3 });
  expect(result.differences).toHaveLength(1);
  expect(result.totalDifferences).toBe(3n);
  expect(result.truncated).toBe(true);
});
it.each([0, -1, 1.2, 1025, NaN])("refuses the invalid report size %s before frame access", async (maxDifferences) => {
  const a = await coordinated();
  await expect(list(a, a, { maxDifferences })).rejects.toThrowError(error("INVALID_LIMIT"));
  expect(a.reads).toEqual([]);
});
it("does not return partial results if a later frame was substituted after publication", async () => {
  const a = await coordinated(),
    b = await coordinated({ records: changed([0, 1, 2]) });
  b.frames[12] = encodeHistoricalRecord(changed([12])[12]!);
  await expect(list(a, b, { maxDifferences: 1 })).rejects.toThrowError(mismatch);
});
it("checks authenticated partition digests against the trusted root", async () => {
  const a = await coordinated();
  await expect(summaries(a, { ...a, pins: { ...a.pins, expectedRoot: { ...a.pins.expectedRoot, hash: other } } })).rejects.toThrowError(mismatch);
});
it("rejects a stale progress pin instead of reporting a missing partition", async () => {
  const a = await coordinated();
  await expect(summaries(a, { ...a, source: { ...a.source, progressDigest: other } })).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
it("rechecks early partition heads after a late mutation on the other side", async () => {
  const a = await coordinated(),
    b = await coordinated();
  const right = {
    ...b,
    source: {
      ...b.source,
      async readPartitionFrame(id: number, p: bigint) {
        if (p === 12n) await a.c.processPartition(0, [{ ...signed[0]!, executionMetadataBytes: Uint8Array.of(4) }]);
        return b.source.readPartitionFrame(id, p);
      },
    },
  };
  await expect(list(a, right)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
it("rejects a rehashed completion claim when authenticated positions are blocked", async () => {
  const f = await coordinated({ policy: createVerificationPolicy(scope) });
  const { policy, manifestDigest, catalogDigest, manifestRef, summary } = await issue(f.source, f.pins, label);
  const receipt = await create({
    ...label,
    policy,
    manifestDigest,
    catalogDigest,
    manifestRef,
    summary: { ...summary, status: "verified", expectedRecords: 13n, readyRecords: 13n, remainingRecords: 0n, missingRecords: 0n, disputedRecords: 0n },
  });
  await expect(summaries(f, { ...f, receipt })).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  await expect(list(f, { ...f, receipt })).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
});
it("refuses missing originals and cancelled reads", async () => {
  const f = await coordinated();
  await expect(list(f, { ...f, source: { ...f.source, readPartitionFrame: () => null } })).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(summaries(f, f, { abortSignal: AbortSignal.abort() })).rejects.toThrowError(error("ABORTED"));
});
it("snapshots both source configurations before awaiting I/O", async () => {
  const a = await coordinated(),
    b = await coordinated();
  const result = list(a, b);
  a.source.progressDigest = other;
  b.source.partitions.partitionCount = 1;
  expect((await result).status).toBe("matched");
});
