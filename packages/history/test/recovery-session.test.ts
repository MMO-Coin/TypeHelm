import { expect, it, vi } from "vitest";
import { encodeHistoricalRecord, resolveExpectedCoverage, resolveVerificationLimits, validateManifest } from "../src/index.js";
import { createMemoryCoverageStore, createRecoverySession } from "../src/recoveryApi.js";
import { accepted, at, countedWindow, error, manifest, row } from "./coverage-fixture.js";
import { cursorFixture, cursorOptions, signaturePolicy } from "./cursor-fixture.js";

const settings = () => ({ ...cursorOptions, policy: signaturePolicy, store: createMemoryCoverageStore() });

it("keeps live findings separate from an oversized unpublished checkpoint", async () => {
  const record = row(0);
  const limits = resolveVerificationLimits({ maxCheckpointBytes: 128 });
  const expected = resolveExpectedCoverage(validateManifest(manifest([record]), limits), () => true);
  const options = settings();
  const session = await createRecoverySession(expected, options);
  await session.processBatch([record]);
  await expect(session.commitProgress()).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { field: "maxCheckpointBytes" } });
  expect(session.getRecoverySummary()).toMatchObject({ dirty: true, complete: true, checkpoint: null });
  expect(await options.store.load(0, 128)).toEqual([null, null]);
});

it("reads only pending positions in the first incomplete cursor batch", async () => {
  const { expected, records } = cursorFixture(6);
  const session = await createRecoverySession(expected, { ...settings(), batchSize: 3 });
  await session.processBatch([records[4]!, records[1]!]);
  const snapshot = session.listMissingRanges();
  const seen: bigint[] = [];
  const batch = await session.processBatch(({ position }) => {
    seen.push(position);
    return position === 0n ? null : encodeHistoricalRecord(records[Number(position)]!);
  });
  expect(seen).toEqual([0n, 2n]);
  expect(batch.results.map((r) => r.position)).toEqual([at(2n)]);
  expect([...snapshot]).toEqual([
    { start: 0n, endExclusive: 1n },
    { start: 2n, endExclusive: 4n },
    { start: 5n, endExclusive: 6n },
  ]);
  expect([...session.listMissingRanges()]).toEqual([
    { start: 0n, endExclusive: 1n },
    { start: 3n, endExclusive: 4n },
    { start: 5n, endExclusive: 6n },
  ]);
  expect(session.getRecoverySummary()).toMatchObject({
    dirty: true,
    checkpoint: null,
    readyRecords: 3n,
    remainingRecords: 3n,
    missingRecords: 3n,
    nextPosition: 0n,
  });
  const read = ({ position }: { position: bigint }) => records[Number(position)]!;
  await session.processBatch(read);
  expect(session.getRecoverySummary().nextPosition).toBe(3n);
  await session.processBatch(read);
  expect(session.getRecoverySummary()).toMatchObject({ complete: true, remainingRecords: 0n, nextPosition: 6n });
  const empty = vi.fn(() => null);
  expect(await session.processBatch(empty)).toEqual({ results: [], byteLength: 0 });
  expect(empty.mock.calls.length).toBe(0);
  const head = await session.commitProgress();
  expect(head.cursor.complete).toBe(true);
  expect(session.getRecoverySummary()).toMatchObject({ checkpoint: head, dirty: false });
});

it("includes retrieved but blocked positions in remaining work under the default strict policy", async () => {
  const record = row(0);
  const session = await createRecoverySession(accepted([record]), { ...cursorOptions, store: createMemoryCoverageStore() });
  const batch = await session.processBatch([record]);
  expect(batch.results[0]!.status).toMatchObject({ record: "retrieved", dependency: "blocked" });
  expect(session.getRecoverySummary()).toMatchObject({ retrievedRecords: 1n, missingRecords: 0n, remainingRecords: 1n, complete: false });
  expect([...session.listMissingRanges()]).toEqual([{ start: 0n, endExclusive: 1n }]);
});

it("rejects unknown totals and unapproved manifests, and completes only a known empty partition", async () => {
  for (const expected of [countedWindow(null), resolveExpectedCoverage(manifest([row(0)]))])
    await expect(createRecoverySession(expected, settings())).rejects.toThrowError(error("MISSING_EVIDENCE"));
  const session = await createRecoverySession(countedWindow(0n), settings());
  expect(session.getRecoverySummary().complete).toBe(true);
  expect([...session.listMissingRanges()]).toEqual([]);
  expect((await session.commitProgress()).cursor.batch).toBeNull();
});

it("enumerates a sparse 300M-position manifest without expanding the partition", async () => {
  const session = await createRecoverySession(countedWindow(300000000n), { ...settings(), partitionCount: 10000, partitionId: 9999 });
  expect([...session.listMissingRanges()]).toEqual([{ start: 299970000n, endExclusive: 300000000n }]);
  const seen: bigint[] = [];
  await session.processBatch(({ position }) => {
    seen.push(position);
    return null;
  });
  expect(seen).toEqual([299970000n, 299970001n, 299970002n, 299970003n, 299970004n]);
  expect(session.getRecoverySummary()).toMatchObject({ dirty: false, remainingRecords: 30000n });
});

it("rolls back earlier staged findings on a cross-partition record or a wrong reader response", async () => {
  const { expected, records } = cursorFixture();
  const session = await createRecoverySession(expected, { ...settings(), partitionCount: 2, partitionId: 1 });
  const initial = session.getRecoverySummary();
  expect(initial.partitionStart).toBe(3n);
  await expect(session.processBatch([records[3]!, records[2]!])).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  await expect(session.processBatch(() => records[4]!)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  await expect(session.processBatch(() => ({ record: records[3]!, position: at(4n) }))).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  expect(session.getRecoverySummary()).toEqual(initial);
});

it("enforces both byte and record bounds and retries a reader's boundary position", async () => {
  const { records } = cursorFixture(3);
  const size = encodeHistoricalRecord(records[0]!).length;
  const limits = resolveVerificationLimits({ maxBatchBytes: 2 * size + 1, maxRecordBytes: size, maxIdentifierBytes: 64 });
  const expected = resolveExpectedCoverage(validateManifest(manifest(records), limits), () => true);
  const session = await createRecoverySession(expected, { ...settings(), batchSize: 3 });
  await expect(session.processBatch([...records, records[0]!])).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { field: "maxBatchRecords" } });
  await expect(session.processBatch(records)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { field: "maxBatchBytes" } });
  expect(session.getRecoverySummary().retrievedRecords).toBe(0n);
  const calls: bigint[] = [];
  const read = ({ position }: { position: bigint }) => {
    calls.push(position);
    return records[Number(position)]!;
  };
  expect((await session.processBatch(read)).byteLength).toBe(size * 2);
  expect((await session.processBatch(read)).byteLength).toBe(size);
  expect(calls).toEqual([0n, 1n, 2n, 2n]);
  expect(session.getRecoverySummary().complete).toBe(true);
});

it("rejects sparse, accessor and malformed input without recording a partial batch", async () => {
  const { expected, records } = cursorFixture();
  const session = await createRecoverySession(expected, settings());
  const getter = vi.fn(() => records[0]!);
  for (const input of [Array(1), Object.defineProperty([], "0", { get: getter }), [records[0]!, new Uint8Array(5)]])
    await expect(session.processBatch(input)).rejects.toThrowError(error("INVALID_RECORD"));
  expect(getter.mock.calls.length).toBe(0);
  expect(session.getRecoverySummary().dirty).toBe(false);
});

it("closes without committing or taking ownership of the store", async () => {
  const options = settings();
  const { expected, records } = cursorFixture();
  const session = await createRecoverySession(expected, options);
  await session.processBatch(records);
  session.close();
  session.close();
  expect(() => session.getRecoverySummary()).toThrowError(error("STALE_CHECKPOINT"));
  expect(() => session.listMissingRanges()).toThrowError(error("STALE_CHECKPOINT"));
  await expect(session.processBatch(records)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(session.commitProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  const fresh = await createRecoverySession(expected, options);
  expect(fresh.getRecoverySummary().retrievedRecords).toBe(0n);
});
