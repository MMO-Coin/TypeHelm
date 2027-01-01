import { expect, it } from "vitest";
import { encodeHistoricalRecord } from "../src/index.js";
import { createMemoryCoverageStore, createRecoverySession, resumeRecovery } from "../src/recoveryApi.js";
import { accepted, row } from "./coverage-fixture.js";
import { cursorFixture, cursorOptions, signaturePolicy } from "./cursor-fixture.js";

const settings = () => ({ ...cursorOptions, policy: signaturePolicy, store: createMemoryCoverageStore() });

it("recognizes the same operation in a batch, across batches and after a restart without republishing", async () => {
  const { expected, records } = cursorFixture();
  const store = createMemoryCoverageStore();
  let writes = 0;
  const options = {
    ...settings(),
    store: {
      ...store,
      commit(change: Parameters<typeof store.commit>[0]) {
        writes++;
        return store.commit(change);
      },
    },
  };
  const session = await createRecoverySession(expected, options);
  const record = records[0]!;
  const first = await session.processBatch([record, encodeHistoricalRecord(record), record]);
  expect(first.results.map((r) => r.duplicate)).toEqual([false, true, true]);
  const id = first.results[0]!.operationId;
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  expect(new Set(first.results.map((r) => r.operationId)).size).toBe(1);
  expect(session.getRecoverySummary().readyRecords).toBe(1n);
  const head = await session.commitProgress();
  expect((await session.processBatch([record])).results[0]!.duplicate).toBe(true);
  expect(await session.commitProgress()).toEqual(head);
  session.close();
  const restored = await resumeRecovery(accepted(records), options, (h) => h.digest === head.digest);
  const item = (await restored.processBatch([record])).results[0]!;
  expect(item).toMatchObject({ operationId: id, duplicate: true });
  expect(restored.getRecoverySummary()).toMatchObject({ dirty: false, readyRecords: 1n });
  expect(await restored.commitProgress()).toEqual(head);
  expect(writes).toBe(1);
});

it("binds operation IDs to manifest content, partition layout, canonical identity and policy, independent of batch boundaries", async () => {
  const { expected, records } = cursorFixture(2);
  const batch = await (await createRecoverySession(expected, settings())).processBatch(records);
  const id = batch.results[0]!.operationId;
  expect(batch.results[1]!.operationId === id).toBe(false);
  for (const [snapshot, change, same] of [
    [accepted(records), { batchSize: 1 }, true],
    [accepted([records[0]!, row(9)]), {}, false],
    [expected, { partitionCount: 2 }, false],
    [expected, { policy: { ...signaturePolicy, requireInclusion: true } }, false],
  ] as const) {
    const other = await createRecoverySession(snapshot, { ...settings(), ...change });
    expect((await other.processBatch([records[0]!])).results[0]!.operationId === id).toBe(same);
  }
});

it("keeps operation IDs and cardinality stable under shuffled retries with repeated durable restarts", async () => {
  const { expected, records } = cursorFixture(25);
  const options = settings();
  let session = await createRecoverySession(expected, options);
  const ids = new Set<string>();
  for (let i = 0; i < 10; i++) {
    const rows = Array.from({ length: 5 }, (_, j) => records[((i * 5 + j) * 7) % 25]!);
    for (const result of (await session.processBatch(rows)).results) {
      expect(result.duplicate).toBe(ids.has(result.operationId));
      ids.add(result.operationId);
    }
    const head = await session.commitProgress();
    session.close();
    session = await resumeRecovery(expected, options, (c) => c.digest === head.digest);
    expect(session.getRecoverySummary().readyRecords).toBe(BigInt(ids.size));
    expect(head.generation).toBe(BigInt(Math.min(i + 1, 5)));
  }
  expect(session.getRecoverySummary().complete).toBe(true);
});
