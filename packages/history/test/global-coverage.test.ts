import { expect, it, vi } from "vitest";
import { createReconstructionCoordinator as create, resumeReconstruction as resume } from "../src/reconstructionApi.js";
import { createMemoryCoverageStore } from "../src/recoveryApi.js";
import { countedWindow, error } from "./coverage-fixture.js";
import { cursorFixture, signaturePolicy } from "./cursor-fixture.js";

const settings = (partitionCount = 3) => ({ partitionCount, evidenceRef: "v1", store: createMemoryCoverageStore(), policy: signaturePolicy });
it.each([1, 2, 3, 6, 7, 10, 10000])("accounts for remainder and empty tail across %i partitions", async (count) => {
  const { records, expected } = cursorFixture(7);
  const opts = settings(count);
  const c = await create(expected, opts);
  const ids = c.listIncompletePartitions();
  expect(ids).toEqual(Array.from({ length: Math.min(7, count) }, (_, id) => id));
  let total = 0n;
  for (const id of [...ids].reverse()) {
    const result = await c.processPartition(id, ({ position }) => records[Number(position)]!);
    total += BigInt(result.results.length);
    expect(c.getGlobalCoverage()).toMatchObject({
      retrievedRecords: total,
      readyRecords: total,
      missingRecords: 7n - total,
      remainingRecords: 7n - total,
      completedPartitions: count - id,
      complete: id === 0,
    });
  }
  const snapshot = await c.commitReconstructionProgress();
  expect(snapshot.heads.map((h) => h.partitionId)).toEqual(ids);
  expect(c.listIncompletePartitions()).toEqual([]);
  expect(snapshot.coverage).toMatchObject({ completedPartitions: count, complete: true, readyRecords: 7n });
});
it.each([1, 10000])("treats a verified empty window as complete with %i partitions and no storage I/O", async (count) => {
  const opts = settings(count);
  const read = vi.spyOn(opts.store, "load");
  const c = await create(countedWindow(0n), opts);
  const source = vi.fn(() => null);
  expect((await c.processPartition(count - 1, source)).summary).toBeNull();
  const p = await c.commitReconstructionProgress();
  expect(p.coverage).toMatchObject({ complete: true, expectedRecords: 0n, completedPartitions: count, checkpointedPartitions: 0 });
  expect((await resume(countedWindow(0n), opts, p.digest)).listIncompletePartitions()).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  expect(source).not.toHaveBeenCalled();
});
it("rejects records addressed to empty partitions", async () => {
  const { expected, records } = cursorFixture(1);
  const c = await create(expected, settings());
  await expect(c.processPartition(1, records)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  expect(c.listIncompletePartitions()).toEqual([0]);
});
it("reports retrieval independently of readiness under strict policy", async () => {
  const { expected, records } = cursorFixture(5);
  const c = await create(expected, { partitionCount: 2, store: createMemoryCoverageStore(), evidenceRef: "strict" });
  await c.processPartition(0, records.slice(0, 3));
  expect(c.getGlobalCoverage()).toMatchObject({
    missingRecords: 2n,
    remainingRecords: 5n,
    retrievedRecords: 3n,
    readyRecords: 0n,
    disputedRecords: 0n,
    complete: false,
  });
  expect(c.listIncompletePartitions()).toEqual([0, 1]);
});
it.each([0, 1, 2])("reopens partition %i on a late dispute and preserves it on restart", async (id) => {
  const { expected, records } = cursorFixture(3);
  const opts = settings();
  const c = await create(expected, opts);
  for (let i = 0; i < 3; i++) await c.processPartition(i, [records[i]!]);
  const before = await c.commitReconstructionProgress();
  expect(before.coverage.complete).toBe(true);
  await c.processPartition(id, [{ ...records[id]!, executionMetadataBytes: Uint8Array.of(3) }]);
  const after = await c.commitReconstructionProgress();
  expect(after.digest).not.toBe(before.digest);
  expect(after.heads[id]?.generation).toBe(2n);
  expect(after.coverage).toMatchObject({
    complete: false,
    missingRecords: 0n,
    disputedRecords: 1n,
    remainingRecords: 1n,
    readyRecords: 2n,
    completedPartitions: 2,
  });
  expect(before.coverage.complete).toBe(true);
  const next = await resume(expected, opts, after.digest);
  expect(next.listIncompletePartitions()).toEqual([id]);
  await next.processPartition(id, [records[id]!]);
  expect(await next.commitReconstructionProgress()).toEqual(after);
});
it("never counts repeated checkpoints twice or writes duplicate data", async () => {
  const { expected, records } = cursorFixture(2);
  const opts = settings(1);
  const write = vi.spyOn(opts.store, "commit");
  const c = await create(expected, opts);
  await c.processPartition(0, records);
  const p = await c.commitReconstructionProgress();
  for (let i = 0; i < 3; i++) {
    const replay = await c.processPartition(0, records);
    expect(replay.results.every((item) => item.duplicate)).toBe(true);
    expect(await c.commitReconstructionProgress()).toEqual(p);
  }
  expect(write).toHaveBeenCalledTimes(1);
  expect(c.getGlobalCoverage().retrievedRecords).toBe(2n);
});
it("tracks sparse unresolved partitions with immutable snapshots", async () => {
  const { expected, records } = cursorFixture(9);
  const c = await create(expected, settings(9));
  for (const i of [1, 3, 5, 7]) await c.processPartition(i, [records[i]!]);
  const ids = c.listIncompletePartitions();
  expect(ids).toEqual([0, 2, 4, 6, 8]);
  const snapshot = await c.commitReconstructionProgress();
  for (const value of [ids, snapshot, snapshot.heads, ...snapshot.heads, snapshot.coverage]) expect(Object.isFrozen(value)).toBe(true);
  await c.processPartition(4, [records[4]!]);
  expect(ids).toEqual([0, 2, 4, 6, 8]);
  expect(c.listIncompletePartitions()).toEqual([0, 2, 6, 8]);
  expect(snapshot.coverage.readyRecords).toBe(4n);
});
it("keeps large missing counts exact beyond the safe integer range", async () => {
  const n = (1n << 63n) + 37n;
  const c = await create(countedWindow(n), settings(10000));
  expect(c.getGlobalCoverage()).toMatchObject({ expectedRecords: n, missingRecords: n, remainingRecords: n, complete: false });
  expect((await c.processPartition(9999, [])).summary?.partitionEndExclusive).toBe(n);
});
