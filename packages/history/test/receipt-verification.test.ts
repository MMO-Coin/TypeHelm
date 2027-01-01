import { expect, it } from "vitest";
import { computeMerkleRoot, createVerificationPolicy, encodeHistoricalRecord } from "../src/index.js";
import { applyVerificationResult, createCoverage, getCoverageSummary, markRetrieved } from "../src/coverage.js";
import {
  createReconstructionReceipt as create,
  decodeReconstructionReceipt as decode,
  encodeReconstructionReceipt as encode,
  exportReconstructionReceipt as issue,
  verifyReconstructionReceipt as verify,
  importArchiveBundle,
  reconstructGlobalMerkle,
  createReconstructionProof,
} from "../src/reconstructionApi.js";
import { error, scope, hash } from "./coverage-fixture.js";
import { coordinated } from "./global-merkle-fixture.js";
import { memory } from "./import-fixture.js";
import { bundle, tree } from "./bundle-fixture.js";

const label = { observerRef: "observer:a", evidenceRef: "local:receipt" };
const missing = error("MISSING_EVIDENCE");
const mismatch = error("ARCHIVE_INTEGRITY_MISMATCH");
const other = "a".repeat(64);
async function submitted(options?: Parameters<typeof coordinated>[0]) {
  const f = await coordinated(options);
  const receipt = await issue(f.source, f.pins, label);
  const wire = await encode(receipt);
  f.reads.length = 0;
  return { ...f, receipt, wire };
}
it("matches independent evidence across different observers, batch sizes, checkpoint IDs and layouts", async () => {
  const first = await submitted({ count: 1 });
  const second = await coordinated({ count: 7, order: "even", batchSize: 1 });
  const pins = { ...second.pins, verificationLimits: { maxBatchRecords: 2 } };
  const local = await issue(second.source, pins, { observerRef: "observer:b", evidenceRef: "other:source" });
  expect(local.commitmentDigest).toBe(first.receipt.commitmentDigest);
  expect(local.digest).not.toBe(first.receipt.digest);
  expect(local.summary.checkpoint.generation).not.toBe(first.receipt.summary.checkpoint.generation);
  second.reads.length = 0;
  const match = await verify(first.wire, pins, second.source);
  expect(match).toMatchObject({ status: "matched", localSummary: { status: "verified", readyRecords: 13n, checkpoint: local.summary.checkpoint } });
  expect(second.reads.map(([, p]) => p)).toEqual(second.records.map((_, i) => BigInt(i)));
  expect(first.reads).toEqual([]);
});
it("preserves known gaps when every retrieved record is ready", async () => {
  const f = await submitted({ ids: [1, 3, 7] });
  expect((await verify(f.wire, f.pins, f.source)).localSummary).toMatchObject({
    status: "reconstructed",
    expectedRecords: 13n,
    readyRecords: 3n,
    missingRecords: 10n,
    remainingRecords: 10n,
  });
});
it("accepts an authenticated empty range with an empty tree", async () => {
  const f = await submitted({ records: [] });
  expect((await verify(f.wire, f.pins, f.source)).localSummary).toMatchObject({ status: "verified", expectedRecords: 0n, readyRecords: 0n });
});
it("binds a published catalog and reports only reconstruction for archive evidence", async () => {
  const b = await bundle();
  const { store } = memory();
  await importArchiveBundle(b.source, b.options, store);
  const source = { archive: store, coverage: tree.coverage };
  const receipt = await issue(source, b.options, label);
  const bytes = await encode(receipt);
  expect(receipt.catalogDigest).toBe(b.built.catalogDigest);
  expect((await verify(bytes, b.options, source)).localSummary).toMatchObject({
    status: "reconstructed",
    retrievedRecords: 4n,
    readyRecords: 0n,
    missingRecords: 4n,
    remainingRecords: 8n,
  });
  await expect(verify(bytes, { ...b.options, catalogDigest: other }, source)).rejects.toThrowError(mismatch);
});
it("retains blocked findings without granting proof or completion", async () => {
  const f = await submitted({ policy: createVerificationPolicy(scope) });
  expect((await verify(f.wire, f.pins, f.source)).localSummary).toMatchObject({
    status: "incomplete",
    retrievedRecords: 13n,
    readyRecords: 0n,
    missingRecords: 0n,
    remainingRecords: 13n,
  });
  await expect(createReconstructionProof(f.source, f.pins, 0n)).rejects.toThrowError(missing);
});
it("never treats a rehashed completion claim as authenticated evidence", async () => {
  const f = await submitted({ policy: createVerificationPolicy(scope) });
  const { policy, manifestDigest, catalogDigest, manifestRef, summary } = f.receipt;
  const forged = await create({
    ...label,
    policy,
    manifestDigest,
    catalogDigest,
    manifestRef,
    summary: { ...summary, status: "verified", expectedRecords: 13n, readyRecords: 13n, remainingRecords: 0n, missingRecords: 0n, disputedRecords: 0n },
  });
  const wire = await encode(forged);
  expect((await decode(wire)).summary.status).toBe("verified");
  await expect(verify(wire, f.pins, f.source)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  expect(f.reads).toHaveLength(13);
});
it("rechecks disputed positions and leaves normal reconstruction strict", async () => {
  const f = await submitted();
  await f.c.processPartition(0, [{ ...f.records[0]!, executionMetadataBytes: Uint8Array.of(7) }]);
  const source = { ...f.source, progressDigest: (await f.c.commitReconstructionProgress()).digest };
  const disputed = await issue(source, f.pins, label);
  const result = await verify(await encode(disputed), f.pins, source);
  expect(result.localSummary).toMatchObject({ status: "disputed", readyRecords: 12n, disputedRecords: 1n, remainingRecords: 1n });
  await expect(verify(f.wire, f.pins, source)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  await expect(reconstructGlobalMerkle(source, f.pins)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
});
it("refuses a receipt as its own evidence and requires authenticated progress for verified claims", async () => {
  const f = await submitted();
  for (const source of [undefined, f.receipt, { coverage: f.source.coverage, archive: memory().store }])
    await expect(verify(f.wire, f.pins, source as never)).rejects.toThrowError(missing);
});
it("isolates portable data and matched reports from the tracker WeakMap", async () => {
  const f = await submitted();
  const tracker = createCoverage(f.source.coverage, { policy: f.pins.policy });
  const claim = await markRetrieved(tracker, f.records[0]!);
  const before = getCoverageSummary(tracker);
  const matched = await verify(f.wire, f.pins, f.source);
  for (const input of [f.receipt, matched.receipt, matched, matched.localSummary]) {
    expect(() => applyVerificationResult(tracker, claim, input as never)).toThrowError(missing);
    expect(getCoverageSummary(tracker)).toEqual(before);
  }
});
it("rejects another network even with a valid local context hash", async () => {
  const f = await submitted();
  const local = { ...scope, genesisHash: hash(5) };
  const expectedRoot = await computeMerkleRoot([], { scope: local, treeId: "portable" });
  await expect(verify(f.wire, { ...f.pins, policy: createVerificationPolicy(local), expectedRoot, manifestDigest: null }, f.source)).rejects.toThrowError(
    error("NETWORK_MISMATCH"),
  );
  expect(f.reads).toEqual([]);
});
it("requires the entire local verification policy before opening storage", async () => {
  const f = await submitted();
  await expect(verify(f.wire, { ...f.pins, policy: createVerificationPolicy(scope) }, f.source)).rejects.toThrowError(error("INVALID_POLICY"));
  expect(f.reads).toEqual([]);
});
it("rejects a different normalized manifest even under the same reference", async () => {
  const f = await submitted();
  const changed = await coordinated({ records: f.records.slice(0, 4) });
  await expect(verify(f.wire, changed.pins, changed.source)).rejects.toThrowError(mismatch);
  expect(changed.reads).toEqual([]);
});
it("requires the exact pinned tree, hash and leaf count", async () => {
  const f = await submitted();
  const root = f.pins.expectedRoot;
  for (const expectedRoot of [{ ...root, hash: other }, { ...root, leafCount: 12n }, await computeMerkleRoot(f.records, { ...f.tree, treeId: "other" })])
    await expect(verify(f.wire, { ...f.pins, expectedRoot }, f.source)).rejects.toThrowError(mismatch);
  expect(f.reads).toEqual([]);
});
it("refuses missing and substituted original bytes even with trusted progress", async () => {
  const f = await submitted();
  await expect(verify(f.wire, f.pins, { ...f.source, readPartitionFrame: () => null })).rejects.toThrowError(missing);
  f.frames[12] = encodeHistoricalRecord({ ...f.records[12]!, executionMetadataBytes: Uint8Array.of(1) });
  await expect(verify(f.wire, f.pins, f.source)).rejects.toThrowError(mismatch);
});
it("detects a partition changed during the last frame read", async () => {
  const f = await submitted();
  const source = {
    ...f.source,
    async readPartitionFrame(id: number, p: bigint) {
      if (p === 12n) await f.c.processPartition(0, [{ ...f.records[0]!, executionMetadataBytes: Uint8Array.of(9) }]);
      return f.source.readPartitionFrame(id, p);
    },
  };
  await expect(verify(f.wire, f.pins, source)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
it("snapshots host pins and partition settings before an asynchronous replay", async () => {
  const f = await submitted();
  const source = { ...f.source, partitions: { ...f.source.partitions } };
  const pins = { ...f.pins };
  const result = verify(f.wire, pins, source);
  source.progressDigest = other;
  source.partitions.partitionCount = 11;
  pins.expectedRoot = { ...pins.expectedRoot, hash: other };
  f.wire.fill(0);
  expect((await result).status).toBe("matched");
});
it("checks cancellation and receipt limits before fetching frames", async () => {
  const f = await submitted();
  const abortSignal = AbortSignal.abort();
  await expect(verify(f.wire, f.pins, f.source, { abortSignal })).rejects.toThrowError(error("ABORTED"));
  await expect(issue(f.source, f.pins, { ...label, abortSignal })).rejects.toThrowError(error("ABORTED"));
  await expect(verify(f.wire, { ...f.pins, limits: { maxReceiptBytes: 10 } }, f.source)).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect(f.reads).toEqual([]);
});
