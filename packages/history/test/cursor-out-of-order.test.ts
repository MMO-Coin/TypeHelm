import { expect, it } from "vitest";
import { applyVerificationResult, createCoverage, getCoverageSummary, markBlocked, markDisputed, markRetrieved } from "../src/coverage.js";
import { createCoverageCursor, resumeCoverageCursor } from "../src/cursor.js";
import { at, error } from "./coverage-fixture.js";
import { cursorFixture, cursorOptions as options, signaturePolicy, verify } from "./cursor-fixture.js";

it("resumes at position two after verifying 0, 1, 3 and 4 and closes only after filling the hole", async () => {
  const { tracker, check } = cursorFixture();
  for (const i of [0, 1, 3, 4]) await check(i);
  const gap = await createCoverageCursor(tracker, options);
  expect(gap).toMatchObject({ highestObservedPosition: 4n, verifiedPrefix: 2n, nextPosition: 2n, complete: false, batch: { pendingPositions: [2n] } });
  expect(await resumeCoverageCursor(tracker, options, structuredClone(gap))).toEqual(gap);
  await check(2);
  const done = await createCoverageCursor(tracker, options);
  expect(done).toMatchObject({ highestObservedPosition: 4n, verifiedPrefix: 5n, nextPosition: 5n, complete: true, batch: null });
  await expect(resumeCoverageCursor(tracker, options, gap)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it("gives the same head after a reordered reconstruction and exact duplicate reports", async () => {
  const { tracker, expected, records, check } = cursorFixture();
  for (const i of [4, 3, 1, 0]) await check(i);
  const head = await createCoverageCursor(tracker, options);
  const replay = createCoverage(expected, { policy: signaturePolicy });
  for (const i of [0, 1, 1, 3, 4, 0]) {
    const { claim, result } = await verify(replay, records[i]!);
    applyVerificationResult(replay, claim, result);
  }
  expect(await resumeCoverageCursor(replay, options, head)).toEqual(head);
});

it.each(["hold", "dispute", "conflicting-frame"])("rewinds the prefix on late %s and invalidates the earlier snapshot", async (reason) => {
  const { tracker, records, check } = cursorFixture();
  for (const i of [1, 4, 3, 0, 2]) await check(i);
  const done = await createCoverageCursor(tracker, options);
  expect(done.complete).toBe(true);
  const change = async () => {
    if (reason === "hold") markBlocked(tracker, at(1n));
    else if (reason === "dispute") markDisputed(tracker, at(1n));
    else await markRetrieved(tracker, { ...records[1]!, executionMetadataBytes: Uint8Array.of(1) });
  };
  await change();
  const blocked = await createCoverageCursor(tracker, options);
  expect(blocked).toMatchObject({
    generation: done.generation + 1n,
    verifiedPrefix: 1n,
    nextPosition: 1n,
    highestObservedPosition: 4n,
    complete: false,
    batch: { pendingPositions: [1n] },
  });
  await change();
  await check(1);
  expect(await createCoverageCursor(tracker, options)).toEqual(blocked);
  await expect(resumeCoverageCursor(tracker, options, done)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it("keeps the prefix blocked when a genuine report lacks evidence", async () => {
  const { expected, records } = cursorFixture();
  const tracker = createCoverage(expected);
  const { result } = await verify(tracker, records[0]!);
  expect(result.dependency).toBe("blocked");
  expect(await createCoverageCursor(tracker, options)).toMatchObject({ verifiedPrefix: 0n, highestObservedPosition: 0n, complete: false });
});

it("refuses a mixed generation if verification changes while the digest is pending", async () => {
  const { tracker, check } = cursorFixture();
  const { claim } = await check(0);
  const pending = createCoverageCursor(tracker, options);
  markDisputed(tracker, claim);
  await expect(pending).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect((await createCoverageCursor(tracker, options)).nextPosition).toBe(0n);
});

it("isolates simultaneous changes and observed positions in other partitions", async () => {
  const { tracker, check } = cursorFixture(8);
  const settings = { ...options, partitionCount: 2 };
  await check(4);
  await check(2);
  const pending = createCoverageCursor(tracker, settings);
  markBlocked(tracker, at(4n));
  const a = await pending;
  expect(a).toMatchObject({ highestObservedPosition: 2n, verifiedPrefix: 0n, nextPosition: 0n, batch: { pendingPositions: [0n, 1n, 3n] } });
  await check(7);
  expect(await resumeCoverageCursor(tracker, settings, a)).toEqual(a);
  const b = await createCoverageCursor(tracker, { ...settings, partitionId: 1 });
  expect(b).toMatchObject({ highestObservedPosition: 7n, nextPosition: 4n, verifiedPrefix: 0n });
  expect(getCoverageSummary(tracker).readyRecords).toBe(2n);
});
