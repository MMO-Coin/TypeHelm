import { isU64 } from "../../proofs/metadata.js";
import type { SessionHistoryRecord } from "../../proofs/session-history.js";
import type { CoverageState, RecordEvidence } from "./types.js";

export function checkCoverage(record: SessionHistoryRecord, manifestRef: string, { verification, summary, position }: RecordEvidence): CoverageState {
  const { slot, genesisHash, programId } = record.identity;
  const scope = verification.policy.scope;
  if (
    scope.genesisHash !== genesisHash ||
    scope.programId !== programId ||
    scope.commitment !== "finalized" ||
    !isU64(scope.startSlot) ||
    typeof scope.endSlotExclusive !== "bigint" ||
    scope.startSlot > slot ||
    slot >= scope.endSlotExclusive ||
    (summary && (summary.manifestRef !== manifestRef || summary.disputedRecords > 0n)) ||
    (position &&
      (position.manifestRef !== manifestRef ||
        position.slot !== slot ||
        position.record === "disputed" ||
        position.availability === "skipped" ||
        position.availability === "verified-empty"))
  )
    return "disputed";
  if (verification.coverage === "incomplete") return "incomplete";
  if (!summary || summary.expectedRecords == null) return "unknown";
  if (
    !position ||
    !isU64(position.position) ||
    position.position >= summary.expectedRecords ||
    position.availability !== "available" ||
    position.record !== "verified" ||
    position.dependency !== "ready" ||
    summary.complete !== true ||
    !isU64(summary.expectedRecords) ||
    summary.expectedRecords === 0n ||
    summary.readyRecords !== summary.expectedRecords ||
    summary.missingRecords !== 0n ||
    summary.disputedRecords !== 0n
  )
    return "incomplete";
  return "complete";
}
