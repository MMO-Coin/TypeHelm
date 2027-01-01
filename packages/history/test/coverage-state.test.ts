import { expect, it } from "vitest";
import { createVerificationPolicy, encodeHistoricalRecord, resolveExpectedCoverage, validateManifest, verifyHistoricalRecord } from "../src/index.js";
import { createCoverage, getCoverageStatus, getCoverageSummary, isCoverageComplete, markRetrieved, applyVerificationResult } from "../src/coverage.js";
import { accepted, at, error, manifest, range, row, scope } from "./coverage-fixture.js";

function window(ranges: unknown[], expectedRecords: bigint | null, startSlot = 10n, endSlotExclusive = 11n) {
  return resolveExpectedCoverage(
    validateManifest({ schemaVersion: 1, scope: { ...scope, startSlot, endSlotExclusive }, manifestRef: "fixture", ranges, expectedRecords }),
    () => true,
  );
}

it("does not accept an unauthenticated, copied or fabricated index", () => {
  const index = manifest([row(0)]);
  for (const expected of [resolveExpectedCoverage(index), structuredClone(resolveExpectedCoverage(index, () => true))]) {
    expect(() => createCoverage(expected)).toThrowError(error("MISSING_EVIDENCE"));
  }
  const tracker = createCoverage(accepted([row(0)]));
  expect(() => getCoverageSummary({ ...tracker })).toThrowError(error("MISSING_EVIDENCE"));
});

it("separates historical availability from local retrieval and dependency readiness", async () => {
  const record = row(0);
  const tracker = createCoverage(accepted([record]));
  const before = getCoverageStatus(tracker, at(0n));
  expect(before).toMatchObject({ slot: 10n, availability: "available", record: "missing", retrieved: false, dependency: "blocked" });
  expect(getCoverageStatus(tracker, { slot: 10n })).toEqual({ slot: 10n, availability: "available" });
  const claim = await markRetrieved(tracker, record);
  expect(claim).toEqual(at(0n));
  expect(getCoverageStatus(tracker, claim)).toMatchObject({ record: "retrieved", retrieved: true, dependency: "blocked" });
  expect(before.record).toBe("missing");
  const summary = getCoverageSummary(tracker);
  for (const value of [tracker, tracker.expected, tracker.policy, claim, before, summary, summary.slots]) expect(Object.isFrozen(value)).toBe(true);
  expect(summary).toMatchObject({ expectedRecords: 1n, missingRecords: 0n, retrievedRecords: 1n, verifiedRecords: 0n, blockedRecords: 1n, complete: false });
});

it.each(["skipped", "verified-empty"])("only accepts evidenced zero-cardinality windows (%s)", async (status) => {
  const value = status === "skipped" ? { startSlot: 10n, endSlotExclusive: 11n, status, evidenceRef: "link" } : range(10, "verified-empty", 0n);
  const tracker = createCoverage(window([value], 0n));
  expect(isCoverageComplete(tracker)).toBe(true);
  expect(getCoverageStatus(tracker, { slot: 10n }).availability).toBe(status);
  expect(() => getCoverageStatus(tracker, at(0n))).toThrowError(error("INVALID_RECORD"));
  await expect(markRetrieved(tracker, row(0))).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
});
it.each(["unknown", "unavailable"])("does not convert a %s range into an empty window", (status) => {
  const tracker = createCoverage(window([{ status, startSlot: 10n, endSlotExclusive: 11n }], null));
  expect(getCoverageSummary(tracker)).toMatchObject({ knownRecords: 0n, expectedRecords: null, complete: false });
  expect(getCoverageStatus(tracker, { slot: 10n }).availability).toBe(status);
  expect(() => getCoverageStatus(tracker, at(0n))).toThrowError(error("MISSING_EVIDENCE"));
});

it("counts known gaps beyond an unresolved prefix without shifting later positions", async () => {
  const first = row(0);
  const expected = window(
    [range(10, "available", 1n, [first]), { status: "unknown", startSlot: 11n, endSlotExclusive: 12n }, range(12, "missing", 3n)],
    null,
    10n,
    13n,
  );
  const tracker = createCoverage(expected, {
    policy: createVerificationPolicy(expected.scope, { requireInclusion: false, requireIndependentEvidence: false, requireExecutionEvidence: false }),
  });
  const claim = await markRetrieved(tracker, first);
  applyVerificationResult(tracker, claim, await verifyHistoricalRecord(first, tracker.policy, { position: { coverage: tracker.expected, claim } }));
  expect(getCoverageSummary(tracker)).toMatchObject({
    expectedRecords: null,
    knownRecords: 4n,
    missingRecords: 3n,
    readyRecords: 1n,
    complete: false,
    slots: { available: 1n, unknown: 1n, unavailable: 1n },
  });
  expect(() => getCoverageStatus(tracker, at(1n))).toThrowError(error("MISSING_EVIDENCE"));
});

it.each([300000000n, 2n ** 53n + 1n, (1n << 64n) - 2n])("keeps exact counts across a sparse %s reservation", async (count) => {
  const record = row(0);
  const expected = window([range(9, "missing", count), range(10, "available", 1n, [record])], count + 1n, 9n);
  const tracker = createCoverage(expected);
  expect(getCoverageStatus(tracker, at(count - 1n))).toMatchObject({ availability: "unavailable", record: "missing", slot: 9n });
  expect(await markRetrieved(tracker, encodeHistoricalRecord(record))).toEqual(at(count));
  expect(getCoverageSummary(tracker)).toMatchObject({ knownRecords: count + 1n, missingRecords: count, blockedRecords: count + 1n });
});

it("reserves count-only records but requires an exact index before retrieval", async () => {
  const tracker = createCoverage(window([range(10, "available", 10n)], 10n));
  expect(getCoverageStatus(tracker, at(9n)).record).toBe("missing");
  await expect(markRetrieved(tracker, row(0))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  expect(getCoverageSummary(tracker).retrievedRecords).toBe(0n);
});
it.each([-1n, 1n, 1n << 64n, 0 as unknown as bigint])("rejects invalid positions %#", (position) => {
  expect(() => getCoverageStatus(createCoverage(accepted([row(0)])), at(position))).toThrowError(error("INVALID_RECORD"));
});
it("rejects incorrect references, out-of-window slots and mismatched scopes", () => {
  const expected = accepted([row(0)]);
  const tracker = createCoverage(expected);
  expect(() => getCoverageStatus(tracker, { manifestRef: "other", position: 0n })).toThrowError(error("CONFLICTING_EVIDENCE"));
  for (const slot of [9n, 11n]) expect(() => getCoverageStatus(tracker, { slot })).toThrowError(error("INVALID_RECORD"));
  expect(() => createCoverage(expected, { policy: createVerificationPolicy({ ...scope, filterVersion: 2 }) })).toThrowError(error("CONFLICTING_EVIDENCE"));
});
