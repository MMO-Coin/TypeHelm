import { expect, it, vi } from "vitest";
import { createReconstructionCoordinator as create, resumeReconstruction as resume } from "../src/reconstructionApi.js";
import { createMemoryCoverageStore, createRecoverySession } from "../src/recoveryApi.js";
import { resolveExpectedCoverage, resolveVerificationLimits, validateManifest, encodeHistoricalRecord } from "../src/index.js";
import { manifest, error, countedWindow, at } from "./coverage-fixture.js";
import { cursorFixture, signaturePolicy } from "./cursor-fixture.js";
import { fixture } from "./page-fixture.js";

const setup = (partitionCount = 2) => ({ partitionCount, evidenceRef: "offline", store: createMemoryCoverageStore(), policy: signaturePolicy });
it.each([1, 10, 100, 1000, 10000])("opens %i logical partitions without allocating their trackers", async (n) => {
  const options = setup(n);
  const read = vi.spyOn(options.store, "load");
  const c = await create(countedWindow(300_000_000n), options);
  expect(c.getGlobalCoverage()).toMatchObject({
    partitionCount: n,
    expectedRecords: 300_000_000n,
    activePartitions: 0,
    checkpointedPartitions: 0,
    remainingRecords: 300_000_000n,
    complete: false,
  });
  expect(c.listIncompletePartitions()).toHaveLength(n);
  expect(read).not.toHaveBeenCalled();
  const result = await c.processPartition(n - 1, () => null);
  expect(result.summary).toMatchObject({ partitionStart: 300_000_000n - 300_000_000n / BigInt(n), partitionEndExclusive: 300_000_000n, checkpoint: null });
  expect(read).toHaveBeenCalledTimes(1);
  c.close();
});

it.each([0, -1, 1.5, 10001, NaN])("rejects partition count %s", async (n) => {
  await expect(create(countedWindow(1n), setup(n))).rejects.toThrowError(error("INVALID_LIMIT"));
});
it.each([-1, 0.5, 2, NaN])("rejects id %s before reading", async (id) => {
  const opts = setup();
  const load = vi.spyOn(opts.store, "load");
  const c = await create(countedWindow(1n), opts);
  await expect(c.processPartition(id, [])).rejects.toThrowError(error("INVALID_RECORD"));
  expect(load).not.toHaveBeenCalled();
});
it.each(["unknown", "unauthenticated"])("rejects %s manifests", async (kind) => {
  const f = cursorFixture();
  const expected = kind === "unknown" ? countedWindow(null) : resolveExpectedCoverage(manifest(f.records));
  await expect(create(expected, setup())).rejects.toThrowError(error("MISSING_EVIDENCE"));
});
it.each(["batch", "claim", "reader"])("rejects cross-partition input via %s atomically", async (kind) => {
  const { records: r, expected } = cursorFixture();
  const opts = setup();
  const c = await create(expected, opts);
  const input = kind === "reader" ? () => r[4]! : kind === "claim" ? [{ record: r[0]!, position: at(4n) }] : [r[0]!, r[4]!];
  await expect(c.processPartition(0, input)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  expect(c.getGlobalCoverage()).toMatchObject({ retrievedRecords: 0n, activePartitions: 0 });
  expect(await opts.store.load(0, 1 << 20)).toEqual([null, null]);
  await c.processPartition(1, [r[4]!]);
  expect(c.getGlobalCoverage().readyRecords).toBe(1n);
});
it.each(["array", "reader"])("returns P1 findings, canonical operation IDs and checkpoint for %s", async (kind) => {
  const { expected, records } = cursorFixture(7);
  const options = setup();
  const c = await create(expected, options);
  const session = await createRecoverySession(expected, { ...options, partitionId: 1, store: createMemoryCoverageStore() });
  const source = kind === "reader" ? ({ position }: { position: bigint }) => encodeHistoricalRecord(records[Number(position)]!) : records.slice(4);
  const batch = await session.processBatch(source);
  const head = await session.commitProgress();
  const result = await c.processPartition(1, source);
  expect(result).toEqual({ ...batch, summary: session.getRecoverySummary() });
  expect(result.summary?.checkpoint).toEqual(head);
  expect(c.listIncompletePartitions()).toEqual([0]);
});
it("follows cursor batch boundaries without skipping a gap", async () => {
  const { expected, records } = cursorFixture(7);
  const c = await create(expected, { ...setup(), batchSize: 2 });
  const seen: bigint[] = [];
  const read = ({ position }: { position: bigint }) => {
    seen.push(position);
    return records[Number(position)]!;
  };
  await c.processPartition(0, [records[1]!]);
  await c.processPartition(0, read);
  await c.processPartition(0, read);
  expect(seen).toEqual([0n, 2n, 3n]);
  expect(c.getGlobalCoverage().readyRecords).toBe(4n);
});
it.each(["inline", "paged"])("reopens %s state against the same identities in the other layout", async (kind) => {
  const { expected, records } = cursorFixture(5);
  const { coverage } = await (await fixture(manifest(records), { pageSize: 2 })).open();
  const options = setup(),
    c = await create(kind === "inline" ? expected : coverage, options);
  await c.processPartition(1, records.slice(3));
  const p = await c.commitReconstructionProgress();
  const next = await resume(kind === "inline" ? coverage : expected, options, p.digest);
  await next.processPartition(0, records.slice(0, 3));
  expect(next.getGlobalCoverage().complete).toBe(true);
});
it.each(["batch", "checkpoint"])("does not count a failed %s limit", async (kind) => {
  const { records } = cursorFixture(2);
  const limits = resolveVerificationLimits(kind === "batch" ? { maxBatchRecords: 1 } : { maxCheckpointBytes: 128 });
  const expected = resolveExpectedCoverage(validateManifest(manifest(records), limits), () => true);
  const c = await create(expected, setup(1));
  await expect(c.processPartition(0, records)).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect((await c.commitReconstructionProgress()).heads).toEqual([]);
  expect(c.getGlobalCoverage().readyRecords).toBe(0n);
});
it("takes a snapshot of worker options", async () => {
  const { expected, records } = cursorFixture(3);
  const opts = setup();
  const opening = create(expected, opts);
  opts.partitionCount = 7;
  opts.evidenceRef = "changed";
  const c = await opening;
  const { summary } = await c.processPartition(1, [records[2]!]);
  expect(summary?.checkpoint?.cursor).toMatchObject({ partitionCount: 2, evidenceRef: "offline" });
});
it("refuses new work and reads after close", async () => {
  const c = await create(countedWindow(1n), setup());
  c.close();
  c.close();
  expect(c.getGlobalCoverage).toThrowError(error("STALE_CHECKPOINT"));
  expect(c.listIncompletePartitions).toThrowError(error("STALE_CHECKPOINT"));
  await expect(c.processPartition(0, [])).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(c.commitReconstructionProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
