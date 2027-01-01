import { createVerificationPolicy, verifyHistoricalRecord, type HistoricalRecord } from "../src/index.js";
import { applyVerificationResult, createCoverage, markRetrieved, type Coverage } from "../src/coverage.js";
import { accepted, row, scope } from "./coverage-fixture.js";

export const cursorOptions = { partitionCount: 1, partitionId: 0, evidenceRef: "fixture:reader-v1", batchSize: 5 };
export const signaturePolicy = createVerificationPolicy(scope, {
  requireInclusion: false,
  requireExecutionEvidence: false,
  requireIndependentEvidence: false,
});

export async function verify(tracker: Coverage, record: HistoricalRecord) {
  const claim = await markRetrieved(tracker, record);
  const result = await verifyHistoricalRecord(record, tracker.policy, { position: { coverage: tracker.expected, claim } });
  applyVerificationResult(tracker, claim, result);
  return { claim, result };
}

export function cursorFixture(count = 5) {
  const records = Array.from({ length: count }, (_, i) => row(i));
  const expected = accepted(records);
  const tracker = createCoverage(expected, { policy: signaturePolicy });
  return { expected, tracker, records, check: (p: number) => verify(tracker, records[p]!) };
}
