import { expect, it } from "vitest";
import { createCoverage, CoveragePartitions, getCoverageSummary, markRetrieved, PackedBitmap } from "../src/coverage.js";
import { createCoverageCursor, resumeCoverageCursor } from "../src/cursor.js";
import { resolveExpectedCoverage, resolveVerificationLimits, validateManifest } from "../src/index.js";
import { countedWindow, error, range, row, scope } from "./coverage-fixture.js";
import { cursorFixture, cursorOptions as options } from "./cursor-fixture.js";

it("starts a bounded batch in a nonzero partition and freezes all nested cursor data", async () => {
  const tracker = createCoverage(countedWindow(35n));
  const settings = {
    ...options,
    partitionCount: 3,
    partitionId: 1,
    extensions: { schemaVersion: 1 as const, archiveFrameRef: "frame:7", merkleFrontierRef: "tree:2" },
  };
  const pending = createCoverageCursor(tracker, settings);
  settings.extensions.archiveFrameRef = "later";
  const cursor = await pending;
  expect(cursor).toMatchObject({
    schemaVersion: 1,
    scope,
    manifestRef: "fixture",
    partitionId: 1,
    partitionCount: 3,
    partitionStart: 12n,
    partitionEndExclusive: 24n,
    segmentIndex: 0n,
    nextPosition: 12n,
    verifiedPrefix: 0n,
    highestObservedPosition: null,
    generation: 0n,
    complete: false,
    policyVersion: 1,
    evidenceRef: options.evidenceRef,
    extensions: { schemaVersion: 1, archiveFrameRef: "frame:7", merkleFrontierRef: "tree:2" },
    batch: { index: 0, startPosition: 12n, endPositionExclusive: 17n, pendingPositions: [12n, 13n, 14n, 15n, 16n] },
  });
  for (const field of [cursor, cursor.scope, cursor.batch, cursor.batch?.pendingPositions, cursor.extensions]) expect(Object.isFrozen(field)).toBe(true);
  for (const digest of [cursor.manifestDigest, cursor.operationId]) expect(digest).toMatch(/^[0-9a-f]{64}$/);
});

it("moves through deterministic batches and stops at the partition end", async () => {
  const { tracker, check } = cursorFixture(15);
  const settings = { ...options, partitionCount: 2, partitionId: 1, batchSize: 3 };
  for (const i of [8, 9, 10, 11]) await check(i);
  const head = await createCoverageCursor(tracker, settings);
  expect(head).toMatchObject({
    nextPosition: 12n,
    verifiedPrefix: 4n,
    batch: { index: 1, startPosition: 11n, endPositionExclusive: 14n, pendingPositions: [12n, 13n] },
  });
  for (const i of [12, 13]) await check(i);
  expect((await createCoverageCursor(tracker, settings)).batch).toEqual({ index: 2, startPosition: 14n, endPositionExclusive: 15n, pendingPositions: [14n] });
  await check(14);
  const done = await createCoverageCursor(tracker, settings);
  expect(done).toMatchObject({ complete: true, nextPosition: 15n, verifiedPrefix: 7n, highestObservedPosition: 14n, segmentIndex: null, batch: null });
  expect(getCoverageSummary(tracker).complete).toBe(false);
  expect(await resumeCoverageCursor(tracker, settings, structuredClone(done))).toEqual(done);
});

it.each([0n, 2n])("completes a known empty partition without inventing a segment (%s)", async (count) => {
  const head = await createCoverageCursor(createCoverage(countedWindow(count)), { ...options, partitionCount: 10000, partitionId: 9999 });
  expect(head).toMatchObject({
    nextPosition: count,
    batch: null,
    segmentIndex: null,
    verifiedPrefix: 0n,
    highestObservedPosition: null,
    generation: 0n,
    complete: true,
  });
});

it("rejects unresolved windows and copied trackers", async () => {
  const tracker = createCoverage(countedWindow(null));
  for (const invalid of [tracker, { ...tracker }]) await expect(createCoverageCursor(invalid, options)).rejects.toThrowError(error("MISSING_EVIDENCE"));
});

it.each([300000000n, 2n ** 53n + 3n, (1n << 64n) - 1n])("uses exact coordinates without enumerating %s positions", async (total) => {
  const tracker = createCoverage(countedWindow(total));
  const settings = { ...options, partitionId: 9999, partitionCount: 10000 };
  const part = new CoveragePartitions(tracker.expected, 10000).partition(9999);
  const head = await createCoverageCursor(tracker, settings);
  expect(head.nextPosition).toBe(part.startPosition);
  expect(head.partitionEndExclusive).toBe(total);
  expect(head.batch?.pendingPositions.at(-1)).toBe(part.startPosition + 4n);
});

it("caps large batches at the segment boundary and honors the accepted limits", async () => {
  const expectedRecords = 65541n;
  const manifest = validateManifest(
    { schemaVersion: 1, manifestRef: "fixture", scope, expectedRecords, ranges: [range(10, "missing", expectedRecords)] },
    resolveVerificationLimits({ maxBatchRecords: 70000 }),
  );
  const tracker = createCoverage(resolveExpectedCoverage(manifest, () => true));
  const cursor = await createCoverageCursor(tracker, { ...options, batchSize: 70000 });
  expect(cursor.batch?.endPositionExclusive).toBe(65536n);
  expect(cursor.batch?.pendingPositions.length).toBe(65536);
  await expect(createCoverageCursor(tracker, { ...options, batchSize: 70001 })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
});

it("an edited retrieval bitmap and a retrieved record cannot substitute for verification", async () => {
  const { tracker, records } = cursorFixture();
  const layout = new CoveragePartitions(tracker.expected, 1);
  const current = await layout.read(0, 0n);
  layout.update(current, new PackedBitmap(5));
  await markRetrieved(tracker, records[4]!);
  const head = await createCoverageCursor(tracker, options);
  expect(head).toMatchObject({ generation: 1n, nextPosition: 0n, highestObservedPosition: 4n, verifiedPrefix: 0n, complete: false });
  expect(head.batch?.pendingPositions).toEqual([0n, 1n, 2n, 3n, 4n]);
});

it("does not jump over a count-only segment to a later observation", async () => {
  const record = row(0);
  const manifest = validateManifest({
    schemaVersion: 1,
    manifestRef: "fixture",
    scope: { ...scope, startSlot: 9n },
    expectedRecords: 65537n,
    ranges: [range(9, "missing", 65536n), range(10, "available", 1n, [record])],
  });
  const tracker = createCoverage(resolveExpectedCoverage(manifest, () => true));
  await markRetrieved(tracker, record);
  expect(await createCoverageCursor(tracker, options)).toMatchObject({ highestObservedPosition: 65536n, segmentIndex: 0n, nextPosition: 0n });
});

it.each([0, -1, 1.5, NaN, Infinity, 2 ** 53])("refuses invalid batch sizes %#", async (batchSize) => {
  await expect(createCoverageCursor(createCoverage(countedWindow(3n)), { ...options, batchSize })).rejects.toThrowError(error("INVALID_LIMIT"));
});
