import { expect, it } from "vitest";
import { createPagedRecoverySession as create, resumePagedRecovery as resume, createRecoverySession, createMemoryCoverageStore } from "../src/recoveryApi.js";
import { at, error } from "./coverage-fixture.js";
import { pagedFixture } from "./paged-fixture.js";

it("reopens holes in order, deduplicates retries and never rewrites untouched pages", async () => {
  const { expected, records: r, options, writes, objects, slots } = pagedFixture();
  const a = await create(expected, options);
  const input = [r[8]!, r[0]!, r[2]!, r[5]!, r[0]!];
  const batch = await a.processBatch(input);
  const legacy = await createRecoverySession(expected, { ...options, store: createMemoryCoverageStore() });
  expect(batch).toEqual(await legacy.processBatch(input));
  expect(batch.results[4]!.duplicate).toBe(true);
  expect(slots.size).toBe(0);
  const first = await a.commitProgress();
  expect(first).toMatchObject({ schemaVersion: 2, generation: 1n, previousDigest: null, retrievedRecords: 4n, readyRecords: 4n, nextPosition: 1n });
  expect(slots.get(0)![0]!.length).toBeLessThan(1024);
  expect(objects.size).toBeGreaterThan(3);
  expect(writes.filter((k) => objects.get(k)![3] === 80)).toHaveLength(3);
  a.close();
  const b = await resume(expected, options, first.digest);
  const gaps = [];
  for await (const gap of b.listMissingRanges()) gaps.push(gap);
  expect(gaps).toEqual([...legacy.listMissingRanges()]);
  writes.length = 0;
  expect((await b.processBatch(input)).results.every((x) => x.duplicate)).toBe(true);
  expect(await b.commitProgress()).toEqual(first);
  expect(writes).toHaveLength(0);
  await b.processBatch([r[1]!]);
  const second = await b.commitProgress();
  expect(writes.filter((k) => objects.get(k)![3] === 80)).toHaveLength(1);
  expect(second).toMatchObject({ generation: 2n, previousDigest: first.digest, nextPosition: 3n });
  const c = await resume(expected, options, (h) => h.digest === second.digest);
  const seen: bigint[] = [];
  while (!c.getRecoverySummary().complete)
    await c.processBatch(({ position }) => {
      seen.push(position);
      return r[Number(position)]!;
    });
  expect(seen).toEqual([3n, 4n, 6n, 7n]);
  const complete = await c.commitProgress();
  expect(complete.nextPosition).toBe(9n);
  await c.processBatch([{ ...r[0]!, transactionBytes: Uint8Array.of(1) }]);
  const late = await c.commitProgress();
  expect(late).toMatchObject({ nextPosition: 0n, disputedRecords: 1n, readyRecords: 8n });
  const d = await resume(expected, options, late.digest);
  await d.processBatch([r[0]!]);
  expect(await d.getCoverageStatus(at(0n))).toMatchObject({ record: "disputed", dependency: "blocked" });
  expect(await d.commitProgress()).toEqual(late);
});

it("requires fresh authenticated state and rejects a changed context before restoration", async () => {
  const { expected, options, records } = pagedFixture();
  const a = await create(expected, options);
  await a.processBatch(records.slice(0, 1));
  const saved = await a.commitProgress();
  await expect(create(expected, options)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(resume(expected, options, () => false)).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(resume(expected, options, "0".repeat(64))).rejects.toThrowError(error("STALE_CHECKPOINT"));
  for (const patch of [{ partitionCount: 2 }, { evidenceRef: "changed" }, { batchSize: 4 }, { paged: { store: options.store } }, { policy: undefined }]) {
    await expect(resume(expected, { ...options, ...patch } as typeof options, saved.digest)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  }
  const reopened = await resume(expected, { ...options, paged: { ...options.paged, limits: { ...options.paged.limits, maxActivePages: 2 } } }, saved.digest);
  expect(reopened.getRecoverySummary().checkpoint).toEqual(saved);
});

it("isolates v1 images in both directions", async () => {
  const { expected, options, records } = pagedFixture();
  const legacy = await createRecoverySession(expected, options);
  await legacy.processBatch([records[0]!]);
  await legacy.commitProgress();
  await expect(create(expected, options)).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  expect((await legacy.commitProgress()).generation).toBe(1n);
  const other = pagedFixture();
  const paged = await create(other.expected, other.options);
  await paged.commitProgress();
  await expect(createRecoverySession(other.expected, other.options)).rejects.toThrow();
});

it("blocks concurrent changes, cancels before publication and preserves atomic batch boundaries", async () => {
  const { expected, options, records, slots } = pagedFixture();
  const a = await create(expected, { ...options, partitionCount: 2 });
  await expect(a.processBatch([records[0]!, records[8]!])).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  expect(a.getRecoverySummary().retrievedRecords).toBe(0n);
  const pending = a.processBatch([records[0]!]);
  await expect(a.commitProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await pending;
  await expect(a.commitProgress({ abortSignal: { aborted: true } })).rejects.toThrowError(error("ABORTED"));
  expect(slots.size).toBe(0);
  expect((await a.commitProgress()).generation).toBe(1n);
  a.close();
  expect(() => a.getRecoverySummary()).toThrowError(error("STALE_CHECKPOINT"));
});
