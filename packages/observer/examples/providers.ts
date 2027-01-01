import assert from "node:assert/strict";
import { createHistoricalProviderSet, verifyHistoricalStream, type HistoricalRecord, type ResolvedCoverage } from "@typehelm/history";
import {
  applyVerificationResult,
  CoveragePartitions,
  createCoverage,
  getCoverageSummary,
  getMissingBitmap,
  getMissingIntervals,
  markRetrieved,
} from "@typehelm/history/coverage";
import { CoveragePersistence, createCoverageCursor, createMemoryCoverageStore, resumeCoverageCursor } from "@typehelm/history/recovery";
import { fixtureReader } from "./archive.ts";

// These groups simulate the policy. They share one local fixture and
// cannot establish the independence of any real provider.
export async function checkSources(records: readonly HistoricalRecord[], coverage: ResolvedCoverage, disagree: boolean) {
  const providerSet = createHistoricalProviderSet(
    new Map([
      [fixtureReader("a"), "first"],
      [fixtureReader("b"), "second"],
      [fixtureReader("c", disagree), "third"],
    ]),
    { minIndependentSources: 2 },
  );
  const tracker = createCoverage(coverage, { providerSet });
  assert.equal(getMissingIntervals(tracker).count(), BigInt(records.length));
  const initial = getMissingBitmap(tracker, 0n);
  const layout = new CoveragePartitions(tracker.expected, 2);
  // This example covers one slot. Pass the original observations array
  // for every record in that slot and read again when the slot changes.
  const observations = await providerSet.readSlot(coverage.scope.startSlot);
  async function* input() {
    for (const record of records) {
      const position = await markRetrieved(tracker, record);
      const { partitionId, segmentIndex, offset } = layout.locate(position);
      const segment = await layout.read(partitionId, segmentIndex);
      const pending = segment.toBitmap();
      pending.remove(offset);
      layout.update(segment, pending, "sparse");
      yield { record, position, observations };
    }
  }
  const findings = [];
  for await (const batch of verifyHistoricalStream(input(), tracker.policy, { coverage: tracker.expected, limits: { maxBatchRecords: 2 } })) {
    for (const { identity, position, result } of batch.results) {
      assert(position);
      const status = applyVerificationResult(tracker, position, result);
      findings.push({
        position: status.position.toString(),
        version: identity.transactionId.transactionVersion,
        signature: result.signature,
        agreement: result.sourceAgreement,
        dependency: status.dependency,
        conflicts: result.sourceReport!.conflicts,
      });
    }
  }
  const summary = getCoverageSummary(tracker);
  // Every record arrived, even in the run with conflicting execution evidence.
  assert.equal(getMissingIntervals(tracker).count(), 0n);
  const received = initial.difference(getMissingBitmap(tracker, 0n));
  assert.equal(received.count(), records.length);
  const store = createMemoryCoverageStore();
  const restored = createCoverage(coverage, { providerSet });
  for (let id = 0; id < layout.partitionCount; id++) {
    for (let index = 0n; index < layout.partition(id).segmentCount; index++) assert.equal((await layout.read(id, index)).cardinality, 0);
    const options = { partitionId: id, partitionCount: layout.partitionCount, evidenceRef: disagree ? "fixture:dissent" : "fixture:agreement" };
    const cursor = await createCoverageCursor(tracker, options);
    const writer = new CoveragePersistence(tracker, options, store);
    const checkpoint = await (await writer.begin(null)).commit();
    const reader = new CoveragePersistence(restored, options, store);
    const saved = await reader.recover((head) => head.digest === checkpoint.digest);
    assert(saved);
    const resumed = await resumeCoverageCursor(restored, options, saved.cursor);
    assert.equal(resumed.operationId, cursor.operationId);
    // Position 1 is present in both runs. Dissent keeps it at the front of the verification backlog.
    if (disagree && id === layout.locate({ manifestRef: cursor.manifestRef, position: 1n }).partitionId) {
      assert.equal(resumed.nextPosition, 1n);
      assert.deepEqual(resumed.batch?.pendingPositions, [1n]);
    } else assert(resumed.complete);
  }
  assert.equal(summary.complete, !disagree);
  assert.deepEqual(getCoverageSummary(restored), summary);
  assert.equal(summary.disputedRecords, disagree ? 1n : 0n);
  return findings;
}
