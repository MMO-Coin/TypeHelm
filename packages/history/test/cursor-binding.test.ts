import { expect, it } from "vitest";
import { createHistoricalProviderSet, createVerificationPolicy } from "../src/index.js";
import { createCoverage, markRetrieved } from "../src/coverage.js";
import { createCoverageCursor, resumeCoverageCursor } from "../src/cursor.js";
import { accepted, countedWindow, error, reader, row, scope } from "./coverage-fixture.js";
import { cursorFixture, cursorOptions as options, signaturePolicy, verify } from "./cursor-fixture.js";

it("binds the accepted manifest contents even when its reference, scope and count match", async () => {
  const { tracker, records } = cursorFixture();
  const head = await createCoverageCursor(tracker, options);
  const other = createCoverage(accepted(records, "missing"), { policy: signaturePolicy });
  const changed = await createCoverageCursor(other, options);
  expect(changed.manifestRef).toBe(head.manifestRef);
  expect(changed.manifestDigest === head.manifestDigest).toBe(false);
  await expect(resumeCoverageCursor(other, options, head)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it("binds policy flags at the same schema version", async () => {
  const { tracker, expected } = cursorFixture();
  const head = await createCoverageCursor(tracker, options);
  const strict = createCoverage(expected, { policy: createVerificationPolicy(scope) });
  expect(strict.policy.version).toBe(head.policyVersion);
  await expect(resumeCoverageCursor(strict, options, head)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it("binds provider thresholds, reader IDs and groups independently of registration order", async () => {
  const { expected, records } = cursorFixture();
  const a = reader("a", records),
    b = reader("b", records),
    c = reader("c", records);
  const readers = new Map([
    [a, "alpha"],
    [b, "beta"],
    [c, "gamma"],
  ]);
  const reversed = new Map([...readers].reverse());
  const manual = createCoverage(expected, { trustedReaders: readers });
  const head = await createCoverageCursor(manual, options);
  expect(await resumeCoverageCursor(createCoverage(expected, { trustedReaders: reversed }), options, head)).toEqual(head);
  const configured = (minIndependentSources: number) =>
    createCoverage(expected, { providerSet: createHistoricalProviderSet(readers, { minIndependentSources }) });
  const providerHead = await createCoverageCursor(configured(2), options);
  await expect(resumeCoverageCursor(configured(3), options, providerHead)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(resumeCoverageCursor(configured(2), options, head)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  readers.set(b, "alpha");
  await expect(resumeCoverageCursor(createCoverage(expected, { trustedReaders: readers }), options, head)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it("distinguishes retrieved frames with identical identities, generations and visible progress", async () => {
  const { tracker, expected, records } = cursorFixture();
  const other = createCoverage(expected, { policy: signaturePolicy });
  await verify(tracker, records[0]!);
  await verify(other, { ...records[0]!, executionMetadataBytes: Uint8Array.of(42) });
  const head = await createCoverageCursor(tracker, options);
  const second = await createCoverageCursor(other, options);
  expect({ ...second, operationId: head.operationId }).toEqual(head);
  await expect(resumeCoverageCursor(other, options, head)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it.each([
  { partitionCount: 3 },
  { partitionId: 1 },
  { batchSize: 4 },
  { evidenceRef: "other" },
  { extensions: { schemaVersion: 1 as const, archiveFrameRef: "changed" } },
])("binds layout, evidence, batch configuration and extension references %#", async (patch) => {
  const { tracker } = cursorFixture();
  const settings = { ...options, partitionCount: 2 };
  const head = await createCoverageCursor(tracker, settings);
  await expect(resumeCoverageCursor(tracker, { ...settings, ...patch }, head)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it.each([
  { schemaVersion: 2 },
  { generation: 99n },
  { verifiedPrefix: 2n },
  { nextPosition: 1n },
  { nextPosition: "0" },
  { segmentIndex: 1n },
  { manifestDigest: "a".repeat(64) },
  { operationId: "a".repeat(64) },
  { highestObservedPosition: 4n },
  { complete: true },
  { extra: true },
  { batch: null },
  { extensions: { schemaVersion: 2 } },
  { scope: {} },
])("refuses a changed saved field even if the remaining cursor matches %#", async (patch) => {
  const { tracker } = cursorFixture();
  const head = await createCoverageCursor(tracker, options);
  await expect(resumeCoverageCursor(tracker, options, { ...head, ...patch })).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it("rejects edited nested batches, absent data and accessors without invoking them", async () => {
  const { tracker } = cursorFixture();
  const head = await createCoverageCursor(tracker, options);
  const bad = Object.defineProperty({ ...head }, "batch", {
    get() {
      throw new Error("unexpected getter");
    },
  });
  const positions = [...head.batch!.pendingPositions];
  positions[0] = 4n;
  for (const input of [bad, null, undefined, {}, { ...head, batch: { ...head.batch, pendingPositions: positions } }]) {
    await expect(resumeCoverageCursor(tracker, options, input)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  }
});

it.each(["", "too long", "x".repeat(257), "a\n", "\u0000"])("refuses invalid evidence references %#", async (evidenceRef) => {
  await expect(createCoverageCursor(createCoverage(countedWindow(1n)), { ...options, evidenceRef })).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it("rejects unsupported versions, unknown extension types and malformed references", async () => {
  const { tracker } = cursorFixture();
  for (const extensions of [{ schemaVersion: 2 }, { schemaVersion: 1, archiveFrameRef: "" }, { schemaVersion: 1, unrecognized: true }])
    await expect(createCoverageCursor(tracker, { ...options, extensions: extensions as never })).rejects.toMatchObject({ name: "HistoryError" });
});

it("does not accept a high watermark and count as a substitute for the same observed set", async () => {
  const records = [row(0), row(1), row(2), row(3)];
  const expected = accepted(records);
  const a = createCoverage(expected),
    b = createCoverage(expected);
  for (const i of [1, 3]) await markRetrieved(a, records[i]!);
  for (const i of [2, 3]) await markRetrieved(b, records[i]!);
  const head = await createCoverageCursor(a, options);
  await expect(resumeCoverageCursor(b, options, head)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
