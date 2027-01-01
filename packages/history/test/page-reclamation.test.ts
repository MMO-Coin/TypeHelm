import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { createFilesystemPagedStore } from "../src/adapters/filesystem.js";
import { createPagedRecoverySession as create, resumePagedRecovery as resume, reclaimPagedCheckpoints as reclaim } from "../src/recoveryApi.js";
import { pagedFixture } from "./paged-fixture.js";
import { error } from "./coverage-fixture.js";

it("retains both generations of every partition and retries interrupted cleanup", async () => {
  const { expected, options, objects, records: r, interrupt, slots } = pagedFixture(10);
  const settings = { ...options, partitionCount: 2 };
  const a = await create(expected, settings);
  const b = await create(expected, { ...settings, partitionId: 1 });
  await a.processBatch([r[0]!]);
  const first = await a.commitProgress();
  await a.processBatch([r[1]!]);
  const prior = await a.commitProgress();
  await a.processBatch([r[4]!]);
  const current = await a.commitProgress();
  await b.processBatch([r[5]!]);
  const other = await b.commitProgress();
  const staged = await resume(expected, settings, current.digest);
  await staged.processBatch([r[2]!]);
  const approve = (id: number, h: { digest: string } | null) => h?.digest === (id ? other : current).digest;
  interrupt(true);
  await expect(reclaim(expected, settings, approve)).rejects.toThrow("sweep interrupted");
  interrupt(false);
  expect(await reclaim(expected, settings, approve)).toBeGreaterThan(0);
  expect(await reclaim(expected, settings, approve)).toBe(0);
  expect(objects.has(first.root!)).toBe(false);
  for (const h of [prior, current, other]) expect(objects.has(h.root!)).toBe(true);
  await expect(staged.commitProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect((await resume(expected, settings, current.digest)).getRecoverySummary().readyRecords).toBe(3n);
  expect((await resume(expected, { ...settings, partitionId: 1 }, other.digest)).getRecoverySummary().readyRecords).toBe(1n);
  slots.set(0, [null, slots.get(0)![1]]);
  expect((await resume(expected, settings, prior.digest)).getRecoverySummary().readyRecords).toBe(2n);
});

it("never sweeps after unauthenticated, damaged or incomplete marking", async () => {
  const { expected, options, slots, objects, records } = pagedFixture();
  const a = await create(expected, options);
  await a.processBatch([records[0]!]);
  const first = await a.commitProgress();
  await a.processBatch([records[1]!]);
  await a.commitProgress();
  const count = objects.size;
  await expect(reclaim(expected, options, () => false)).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(reclaim(expected, options, () => true, { abortSignal: { aborted: true } })).rejects.toThrowError(error("ABORTED"));
  const pair = slots.get(0)!;
  slots.set(0, [new Uint8Array(1), pair[1]]);
  await expect(reclaim(expected, options, () => true)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  slots.set(0, pair);
  objects.get(first.root!)!.fill(0);
  await expect(reclaim(expected, options, () => true)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(objects.size).toBe(count);
});

it("reopens actual files, discards abandoned batches and survives loss of the newest slot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paged-gc-"));
  try {
    const { expected, options, records: r } = pagedFixture();
    const open = () => {
      const store = createFilesystemPagedStore(dir);
      return { ...options, store, paged: { ...options.paged, store } };
    };
    const a = await create(expected, open());
    await a.processBatch([r[1]!]);
    const first = await a.commitProgress();
    await a.processBatch([r[0]!]);
    const second = await a.commitProgress();
    await a.processBatch([r[8]!]);
    a.close();
    const root = join(dir, "paged-v2");
    const path = join(root, "coverage-0-1.json");
    const count = readdirSync(join(root, "pages")).length;
    const head = readFileSync(path);
    expect((await resume(expected, open(), second.digest)).getRecoverySummary().readyRecords).toBe(2n);
    expect(await reclaim(expected, open(), (_, h) => h?.digest === second.digest)).toBeGreaterThan(0);
    expect(readdirSync(join(root, "pages")).length).toBeLessThan(count);
    expect(readFileSync(path)).toEqual(head);
    writeFileSync(path, head.subarray(0, 9));
    const fallback = await resume(expected, open(), first.digest);
    expect(fallback.getRecoverySummary().readyRecords).toBe(1n);
    await fallback.processBatch([r[3]!]);
    const repaired = await fallback.commitProgress();
    expect(repaired.generation).toBe(2n);
    expect((await resume(expected, open(), repaired.digest)).getRecoverySummary().readyRecords).toBe(2n);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
