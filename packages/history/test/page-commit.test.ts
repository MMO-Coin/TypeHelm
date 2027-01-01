import { expect, it } from "vitest";
import { createPagedRecoverySession as create, resumePagedRecovery as resume } from "../src/recoveryApi.js";
import { createReconstructionCoordinator, resumeReconstruction, reconstructGlobalMerkle } from "../src/reconstructionApi.js";
import { computeMerkleRoot, encodeHistoricalRecord } from "../src/index.js";
import { pagedFixture } from "./paged-fixture.js";
import { error, scope } from "./coverage-fixture.js";

it("allows identical retries but refuses stale writers and stale no-op replays", async () => {
  const { expected, options, records: r } = pagedFixture();
  const [a, b, c] = await Promise.all([create(expected, options), create(expected, options), create(expected, options)]);
  await a.processBatch([r[0]!]);
  await b.processBatch([r[0]!]);
  await c.processBatch([r[1]!]);
  const [first, duplicate] = await Promise.all([a.commitProgress(), b.commitProgress()]);
  expect(duplicate).toEqual(first);
  await expect(c.commitProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await a.processBatch([r[1]!]);
  const second = await a.commitProgress();
  await expect(b.commitProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(resume(expected, options, first.digest)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect((await resume(expected, options, second.digest)).getRecoverySummary().readyRecords).toBe(2n);
});

it("CAS protects both predecessors when a writer wins during head publication", async () => {
  const { expected, options, store, records: r } = pagedFixture();
  const winner = await create(expected, options);
  await winner.processBatch([r[3]!]);
  const other = await create(expected, {
    ...options,
    store: {
      ...store,
      async commit(change) {
        await winner.commitProgress();
        return store.commit(change);
      },
    },
  });
  await other.processBatch([r[1]!]);
  await expect(other.commitProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect((await resume(expected, options, (await winner.commitProgress()).digest)).getRecoverySummary().retrievedRecords).toBe(1n);
});

it("reconstructs ordered frames from paged coordinator heads after a cold restart", async () => {
  const { expected, options, records } = pagedFixture(12);
  const settings = { ...options, partitionCount: 2 };
  const c = await createReconstructionCoordinator(expected, settings);
  for (const id of [1, 0]) {
    await c.processPartition(id, records.slice(id * 6, id * 6 + 3));
    const result = await c.processPartition(id, records.slice(id * 6 + 3, id * 6 + 6));
    expect(result.summary?.checkpoint?.schemaVersion).toBe(2);
  }
  const snapshot = await c.commitReconstructionProgress();
  expect(snapshot.coverage.complete).toBe(true);
  c.close();
  const restored = await resumeReconstruction(expected, settings, snapshot.digest);
  expect(restored.getGlobalCoverage()).toEqual(snapshot.coverage);
  const expectedRoot = await computeMerkleRoot(records, { scope, treeId: "paged", coverage: expected });
  const positions: bigint[] = [];
  const result = await reconstructGlobalMerkle(
    {
      coverage: expected,
      partitions: settings,
      progressDigest: snapshot.digest,
      readPartitionFrame(_id, p) {
        positions.push(p);
        return encodeHistoricalRecord(records[Number(p)]!);
      },
    },
    { schemaVersion: 1, expectedRoot, policy: options.policy, manifestDigest: snapshot.manifestDigest, catalogDigest: null },
  );
  expect(result).toMatchObject({ status: "verified", root: expectedRoot });
  expect(positions).toEqual(records.map((_, i) => BigInt(i)));
  restored.close();
});

it("validates only the changed path at commit even when the partition spans multiple directory levels", async () => {
  const { expected, options, objects, records, store, writes } = pagedFixture(96);
  const settings = { ...options, batchSize: 100 };
  const session = await create(expected, settings);
  await session.processBatch(records.slice(0, 95));
  const first = await session.commitProgress();
  expect(first.readyRecords).toBe(95n);
  writes.length = 0;
  await session.processBatch([records[95]!]);
  const reads: string[] = [];
  const original = store.read;
  store.read = (key, size) => {
    reads.push(key);
    return original(key, size);
  };
  const updated = await session.commitProgress();
  expect(writes).toHaveLength(3);
  expect(reads.filter((key) => objects.get(key)![3] === 80)).toHaveLength(1);
  expect(reads.length).toBeLessThanOrEqual(5);
  expect((await resume(expected, settings, updated.digest)).getRecoverySummary().complete).toBe(true);
});

it("refuses publication when a staged leaf disappears before the head switch", async () => {
  const { expected, options, objects, records, writes } = pagedFixture();
  const a = await create(expected, options);
  await a.processBatch([records[0]!]);
  const saved = await a.commitProgress();
  writes.length = 0;
  await a.processBatch([records[3]!]);
  objects.delete(writes[0]!);
  await expect(a.commitProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect((await resume(expected, options, saved.digest)).getRecoverySummary().readyRecords).toBe(1n);
});
