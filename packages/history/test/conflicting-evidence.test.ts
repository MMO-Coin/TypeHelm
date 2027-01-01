import { expect, it } from "vitest";
import { createHistoricalProviderSet } from "../src/index.js";
import { createMemoryCoverageStore, createRecoverySession, resumeRecovery } from "../src/recoveryApi.js";
import { accepted, reader, row } from "./coverage-fixture.js";
import { cursorOptions, signaturePolicy } from "./cursor-fixture.js";

it("reports a dispute for both outcomes of a conflicting batch and never counts the identity twice", async () => {
  const record = row(0);
  const session = await createRecoverySession(accepted([record]), { ...cursorOptions, store: createMemoryCoverageStore(), policy: signaturePolicy });
  const batch = await session.processBatch([record, { ...record, executionMetadataBytes: Uint8Array.of(1) }]);
  expect(batch.results[0]!.operationId).toBe(batch.results[1]!.operationId);
  for (const item of batch.results) expect(item).toMatchObject({ duplicate: false, status: { record: "disputed", dependency: "blocked" } });
  expect(session.getRecoverySummary()).toMatchObject({ retrievedRecords: 1n, readyRecords: 0n, disputedRecords: 1n, remainingRecords: 1n });
});

it("reopens an earlier gap on a changed frame and preserves the dispute through restart and replay", async () => {
  const records = [row(0), row(1)];
  const expected = accepted(records);
  const options = { ...cursorOptions, store: createMemoryCoverageStore(), policy: signaturePolicy };
  const session = await createRecoverySession(expected, options);
  const first = await session.processBatch(records);
  const complete = await session.commitProgress();
  const resumed = await resumeRecovery(expected, options, (h) => h.digest === complete.digest);
  const disputed = await resumed.processBatch([{ ...records[0]!, transactionBytes: Uint8Array.of(0) }]);
  expect(disputed.results[0]).toMatchObject({ operationId: first.results[0]!.operationId, status: { record: "disputed", dependency: "blocked" } });
  expect([...resumed.listMissingRanges()]).toEqual([{ start: 0n, endExclusive: 1n }]);
  const head = await resumed.commitProgress();
  expect(head.cursor.nextPosition).toBe(0n);
  const retry = await resumeRecovery(expected, options, (h) => h.digest === head.digest);
  await retry.processBatch(records);
  expect(retry.getRecoverySummary()).toMatchObject({ dirty: false, complete: false, disputedRecords: 1n, readyRecords: 1n, missingRecords: 0n });
  expect(await retry.commitProgress()).toEqual(head);
});

it("promotes insufficient evidence and then disputes contradictory finalized execution after restore", async () => {
  const record = row(0),
    records = [record];
  let failed = false;
  const a = reader("a", records, () => ({ err: failed ? "failed" : null }));
  const b = reader("b", records, () => ({ err: failed ? "failed" : null }));
  const options = {
    ...cursorOptions,
    store: createMemoryCoverageStore(),
    trustedReaders: new Map([
      [a, "one"],
      [b, "two"],
    ]),
  };
  const expected = accepted(records);
  const session = await createRecoverySession(expected, options);
  const initial = await session.processBatch([record]);
  expect(initial.results[0]!.status.dependency).toBe("blocked");
  const input = async () => ({ record, observations: await Promise.all([a.readSlot(10n), b.readSlot(10n)]) });
  const fresh = await session.processBatch([await input()]);
  expect(fresh.results[0]).toMatchObject({ duplicate: false, operationId: initial.results[0]!.operationId, status: { dependency: "ready" } });
  const head = await session.commitProgress();
  failed = true;
  const resumed = await resumeRecovery(expected, options, (h) => h.digest === head.digest);
  const conflict = await resumed.processBatch([await input()]);
  expect(conflict.results[0]).toMatchObject({ duplicate: false, result: { execution: "failed" }, status: { record: "disputed", dependency: "blocked" } });
});

it("keeps provider disagreement visible in the verification report", async () => {
  const record = row(0);
  const providerSet = createHistoricalProviderSet(
    new Map([
      [reader("a", [record]), "one"],
      [reader("b", [record], () => ({ err: "failed" })), "two"],
    ]),
  );
  const session = await createRecoverySession(accepted([record]), { ...cursorOptions, providerSet, store: createMemoryCoverageStore() });
  const report = await session.processBatch(async () => ({ record, observations: await providerSet.readSlot(10n) }));
  expect(report.results[0]).toMatchObject({
    result: { sourceAgreement: "disputed", sourceReport: { conflicts: ["execution"] } },
    status: { record: "disputed" },
  });
  expect(session.getRecoverySummary().complete).toBe(false);
});
