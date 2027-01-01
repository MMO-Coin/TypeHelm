import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { createHistoricalProviderSet, createRecordIdentity, validateManifest, verifyHistoricalRecord } from "../src/index.js";
import { applyVerificationResult, createCoverage, getCoverageSummary, getCoverageStatus, markBlocked, markDisputed, markRetrieved } from "../src/coverage.js";
import { createPagedCoverage, type FindingStore } from "../src/recoveryApi.js";
import { accepted, at, countedWindow, error, hash, range, reader, row, scope } from "./coverage-fixture.js";
import { fixture } from "./page-fixture.js";

const options = { partitionCount: 1, partitionId: 0, evidenceRef: "snapshot", limits: { maxPhysicalPageBytes: 520, maxActivePages: 1 } };

function memory() {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    read: (digest: string) => objects.get(digest) ?? null,
    write: (digest: string, bytes: Uint8Array) => {
      objects.set(digest, bytes);
    },
  };
}

it("matches P1 status, summary, replay, sticky holds and disputes across eviction", async () => {
  const rows = Array.from({ length: 8 }, (_, i) => row(i));
  const providerSet = createHistoricalProviderSet(new Map([reader("a", rows), reader("b", rows)].map((reader, i) => [reader, String(i)])));
  const expected = accepted(rows);
  const plain = createCoverage(expected, { providerSet });
  const store = memory();
  const paged = await createPagedCoverage(expected, { ...options, store, providerSet });
  const observations = await providerSet.readSlot(10n);
  for (const i of [0, 6, 1, 7, 3, 4, 2, 5]) {
    const record = rows[i]!;
    const claim = await markRetrieved(plain, record);
    expect(await paged.markRetrieved(record)).toEqual(claim);
    const verify = (tracker: typeof plain) => verifyHistoricalRecord(record, tracker.policy, { position: { coverage: tracker.expected, claim }, observations });
    const own = await verify(paged);
    const other = await verify(plain);
    await expect(paged.applyVerificationResult(claim, other)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
    await expect(paged.applyVerificationResult(claim, { ...own })).rejects.toThrowError(error("MISSING_EVIDENCE"));
    expect(await paged.applyVerificationResult(claim, own)).toEqual(applyVerificationResult(plain, claim, other));
    expect(paged.getCoverageSummary()).toEqual(getCoverageSummary(plain));
  }
  expect(paged.getCoverageSummary().complete).toBe(true);
  const head = await paged.flush();
  const writes = store.objects.size;
  for (const record of rows) await paged.markRetrieved(record);
  expect(await paged.flush()).toBe(head);
  expect(store.objects.size).toBe(writes);
  expect(await paged.markBlocked(at(0n))).toEqual(markBlocked(plain, at(0n)));
  expect(await paged.markDisputed(at(7n))).toEqual(markDisputed(plain, at(7n)));
  const conflicting = { ...rows[4]!, transactionBytes: Uint8Array.of(1) };
  await paged.markRetrieved(conflicting);
  await markRetrieved(plain, conflicting);
  expect(await paged.flush()).not.toBe(head);
  for (let i = 0; i < rows.length; i++) expect(await paged.getCoverageStatus(at(BigInt(i)))).toEqual(getCoverageStatus(plain, at(BigInt(i))));
  expect(paged.getCoverageSummary()).toEqual(getCoverageSummary(plain));
  expect(paged.getCoverageSummary()).toMatchObject({ readyRecords: 5n, disputedRecords: 2n, complete: false });
  const fresh = await createPagedCoverage(expected, { ...options, store, providerSet });
  expect(fresh.getCoverageSummary().retrievedRecords).toBe(0n);
});

it("requires an accepted known manifest, exact index, partition and original result", async () => {
  const store = memory();
  const opts = { ...options, store };
  await expect(createPagedCoverage(countedWindow(null), opts)).rejects.toThrowError(error("MISSING_EVIDENCE"));
  const unindexed = await createPagedCoverage(countedWindow(1n), opts);
  await expect(unindexed.markRetrieved(row(0))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  const rows = [row(0), row(1), row(2)];
  const expected = accepted(rows);
  const tracker = await createPagedCoverage(expected, { ...opts, partitionCount: 2, partitionId: 1 });
  await expect(tracker.markRetrieved(rows[1]!)).rejects.toThrowError(error("INVALID_RECORD"));
  await expect(tracker.getCoverageStatus({ ...at(2n), manifestRef: "other" })).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
  await expect(tracker.markBlocked(at(2n))).rejects.toThrowError(error("MISSING_EVIDENCE"));
  const record = rows[2]!;
  const seek = tracker.markRetrieved(record);
  await expect(tracker.flush()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(await seek).toEqual(at(2n));
  expect(tracker.getCoverageSummary()).toMatchObject({ retrievedRecords: 1n, missingRecords: 2n });
  expect(await tracker.flush()).toBeTruthy();
  const changed = await createPagedCoverage(expected, { ...opts, partitionCount: 2, partitionId: 1, evidenceRef: "different" });
  await changed.markRetrieved(record);
  expect(await changed.flush()).not.toEqual(await tracker.flush());
});

it.each([30_000, 100_000])("stores and rereads %i findings in one partition with a one-page cache", { timeout: 300000 }, async (count) => {
  const dir = mkdtempSync(join(tmpdir(), "typehelm-findings-"));
  try {
    const total = BigInt(count);
    const manifest = validateManifest({ schemaVersion: 1, scope, manifestRef: "fixture", expectedRecords: total, ranges: [range(10, "missing", total)] });
    function identity(transactionIndex: number) {
      return createRecordIdentity({
        ...scope,
        slot: 10n,
        blockHash: hash(10),
        transactionIndex,
        instructionPath: [],
        transactionId: { transactionVersion: 0, scheme: "test", bytes: Uint8Array.of(1) },
      });
    }
    const index = await fixture(manifest, {
      pageSize: 512,
      identities: function* () {
        for (let i = 0; i < count; i++) yield identity(i);
      },
    });
    const { coverage } = await index.open({ limits: { maxActiveManifestPages: 1 } });
    let pages = 0,
      largest = 0;
    const store: FindingStore = {
      read: (key) => readFileSync(join(dir, key)),
      write(key, bytes) {
        if (bytes[3] === 80) pages++;
        largest = Math.max(largest, bytes.length);
        writeFileSync(join(dir, key), bytes);
      },
    };
    const tracker = await createPagedCoverage(coverage, { ...options, store, limits: { maxActivePages: 1 } });
    for (let i = 0; i < count; i++) {
      const claim = await tracker.markRetrieved({ schemaVersion: 1, identity: identity(i), transactionBytes: Uint8Array.of(1) });
      if (claim.position !== BigInt(i)) throw Error("Wrong absolute position");
    }
    const root = await tracker.flush();
    expect(root).toMatch(/^[0-9a-f]{64}$/);
    const { positionsPerPage } = tracker.stats();
    expect(pages).toBe(Math.ceil(count / Number(positionsPerPage)));
    expect(largest).toBeLessThanOrEqual(65536);
    expect(tracker.getCoverageSummary()).toMatchObject({ retrievedRecords: total, verifiedRecords: 0n, missingRecords: 0n, complete: false });
    for (let i = 0n; i < total; i++) {
      const status = await tracker.getCoverageStatus(at(i));
      if (status.record !== "retrieved" || status.dependency !== "blocked") throw Error("Lost finding");
    }
    expect(tracker.stats()).toMatchObject({ activePages: 1, dirtyPages: 0 });
    expect(await tracker.flush()).toBe(root);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
