import { expect, it } from "vitest";
import { createCoverage, getCoverageSummary, markBlocked, markDisputed, markRetrieved } from "../src/coverage.js";
import { CoveragePersistence, createMemoryCoverageStore, resumeCoverageCursor, type CoverageStore } from "../src/recoveryApi.js";
import { cursorFixture, cursorOptions as options, signaturePolicy, verify } from "./cursor-fixture.js";
import { at, error } from "./coverage-fixture.js";

it("loads, prepares, aborts and atomically commits only once", async () => {
  const { tracker, check } = cursorFixture();
  const db = new CoveragePersistence(tracker, options, createMemoryCoverageStore());
  expect(await db.compareGeneration(null)).toBe(true);
  await check(0);
  const pending = await db.begin(null);
  expect(await db.load()).toBe(null);
  pending.abort();
  await expect(pending.commit()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(await db.load()).toBe(null);
  const tx = await db.begin(null);
  const saved = await tx.commit();
  expect(saved.generation).toBe(1n);
  expect(saved.cursor.generation).toBe(2n);
  expect(await db.load()).toEqual(saved);
  expect(await db.compareGeneration(saved)).toBe(true);
  expect(await db.compareGeneration({ ...saved, digest: "0".repeat(64) })).toBe(false);
  expect(() => tx.abort()).toThrowError(error("STALE_CHECKPOINT"));
  await expect(tx.commit()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(db.begin(null)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it("rejects live edits between prepare and commit without publishing a mixed generation", async () => {
  const { tracker, check } = cursorFixture();
  const db = new CoveragePersistence(tracker, options, createMemoryCoverageStore());
  await check(0);
  const candidate = await db.begin(null);
  markBlocked(tracker, at(0n));
  await expect(candidate.commit()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(await db.load()).toBe(null);
});

it("compares both predecessors, deduplicates concurrent retries and refuses a stale writer", async () => {
  const { tracker, check, expected, records } = cursorFixture();
  const other = createCoverage(expected, { policy: signaturePolicy });
  const store = createMemoryCoverageStore();
  const a = new CoveragePersistence(tracker, options, store),
    b = new CoveragePersistence(other, options, store);
  await check(0);
  await verify(other, records[1]!);
  const one = await a.begin(null),
    duplicate = await a.begin(null),
    conflict = await b.begin(null);
  const saved = await one.commit();
  expect(await duplicate.commit()).toEqual(saved);
  await expect(conflict.commit()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(b.begin(saved)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  const replay = await a.begin(saved);
  expect(await replay.commit()).toEqual(saved);
  await check(1);
  const next = await (await a.begin(saved)).commit();
  expect(next.previousDigest).toBe(saved.digest);
  expect(next.generation).toBe(2n);
  expect(await a.compareGeneration(saved)).toBe(false);
});

it("recovers a gap, dispute, hold and original frame digests without replaying all records", async () => {
  const { tracker, expected, records, check } = cursorFixture();
  const store = createMemoryCoverageStore();
  const owner = new CoveragePersistence(tracker, options, store);
  for (const i of [4, 0, 1, 3]) await check(i);
  markBlocked(tracker, at(3n));
  markDisputed(tracker, at(4n));
  const head = await (await owner.begin(null)).commit();
  const fresh = createCoverage(expected, { policy: signaturePolicy });
  const db = new CoveragePersistence(fresh, options, store);
  expect(await db.load()).toEqual(head);
  expect(getCoverageSummary(fresh).retrievedRecords).toBe(0n);
  await expect(db.recover(() => false)).rejects.toThrowError(error("MISSING_EVIDENCE"));
  expect(getCoverageSummary(fresh).retrievedRecords).toBe(0n);
  const restored = await db.recover((h) => h.digest === head.digest);
  expect(restored).toEqual(head);
  expect(getCoverageSummary(fresh)).toEqual(getCoverageSummary(tracker));
  expect(await resumeCoverageCursor(fresh, options, head.cursor)).toEqual(head.cursor);
  await expect(db.recover(() => true)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await verify(fresh, records[2]!);
  const next = await (await db.begin(head)).commit();
  expect(next.cursor.nextPosition).toBe(3n);
  await markRetrieved(fresh, { ...records[0]!, executionMetadataBytes: Uint8Array.of(3) });
  const dispute = await (await db.begin(next)).commit();
  expect(dispute.cursor.nextPosition).toBe(0n);
  expect(getCoverageSummary(fresh).disputedRecords).toBe(2n);
});

it("restores disjoint partitions independently and never overwrites live findings", async () => {
  const { tracker, expected, check } = cursorFixture(8);
  const store = createMemoryCoverageStore();
  const fresh = createCoverage(expected, { policy: signaturePolicy });
  for (const i of [0, 3, 4, 7]) await check(i);
  for (const partitionId of [1, 0]) {
    const settings = { ...options, partitionCount: 2, partitionId };
    const saved = await (await new CoveragePersistence(tracker, settings, store).begin(null)).commit();
    const target = new CoveragePersistence(fresh, settings, store);
    expect(await target.recover(() => true)).toEqual(saved);
    expect(await resumeCoverageCursor(fresh, settings, saved.cursor)).toEqual(saved.cursor);
  }
  expect(getCoverageSummary(fresh)).toEqual(getCoverageSummary(tracker));
});

it.each(["read", "publication", "ack", "conflict"])("propagates adapter failure during %s", async (mode) => {
  const { tracker } = cursorFixture();
  const store: CoverageStore = {
    load: () => {
      if (mode === "read") throw new Error("read failure");
      return [null, null];
    },
    commit: () => {
      if (mode === "publication") throw new Error("commit failure");
      return (mode === "ack" ? "invalid" : "conflict") as "conflict";
    },
  };
  const run = async () => (await new CoveragePersistence(tracker, options, store).begin(null)).commit();
  await expect(run()).rejects.toThrow();
});

it.each(["evidence", "partition count", "batch", "policy"])("rejects a changed %s before installing coverage", async (change) => {
  const { tracker, expected, check } = cursorFixture();
  const store = createMemoryCoverageStore();
  await check(0);
  await (await new CoveragePersistence(tracker, options, store).begin(null)).commit();
  const fresh = createCoverage(expected, change === "policy" ? {} : { policy: signaturePolicy });
  const modified = {
    ...options,
    ...(change === "evidence" ? { evidenceRef: "v2" } : change === "partition count" ? { partitionCount: 2 } : change === "batch" ? { batchSize: 2 } : {}),
  };
  await expect(new CoveragePersistence(fresh, modified, store).recover(() => true)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(getCoverageSummary(fresh).retrievedRecords).toBe(0n);
});
