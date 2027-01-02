import type { SessionHistoryRecord } from "../../proofs/session-history.js";
import { checkCoverage } from "./coverage.js";
import type { RecordEvidence } from "./types.js";

/** A single packet verifier cannot infer completeness of a manifest window. */
export function assessRecord(record: SessionHistoryRecord, evidence: RecordEvidence, manifestRef: string, expected: "succeeded" | "failed") {
  const coverage = checkCoverage(record, manifestRef, evidence);
  const v = evidence.verification;
  const { policy } = v;
  if (
    coverage === "disputed" ||
    v.structure === "invalid" ||
    v.identity === "mismatched" ||
    v.signature === "invalid" ||
    v.inclusion === "disputed" ||
    v.sourceAgreement === "disputed" ||
    v.archiveIntegrity === "mismatched" ||
    (v.execution === "failed" && expected === "succeeded") ||
    (v.execution === "successful" && expected === "failed")
  ) {
    return { coverage, status: "disputed" } as const;
  }
  if (
    v.schemaVersion !== 1 ||
    !["unknown", "complete", "incomplete"].includes(v.coverage) ||
    !["unknown", "matched"].includes(v.archiveIntegrity) ||
    v.structure !== "valid" ||
    v.identity !== "matched" ||
    v.signature !== "valid" ||
    v.inclusion !== "verified" ||
    policy.requireSignature !== true ||
    policy.requireInclusion !== true ||
    policy.requireExecutionEvidence !== true ||
    !["insufficient", "agreed"].includes(v.sourceAgreement) ||
    v.execution !== (expected === "succeeded" ? "successful" : "failed")
  )
    return { coverage, status: "unresolved" } as const;
  const independent = v.sourceAgreement === "agreed" && policy.requireIndependentEvidence === true;
  if (expected === "failed") return { coverage, status: "failed" } as const;
  if (v.dependency !== "ready" || (policy.requireIndependentEvidence !== false && !independent)) return { coverage, status: "unresolved" } as const;
  return { coverage, status: independent ? "independent" : "matched" } as const;
}

/** Missing observations never cancel a conflicting observation. */
export function economicConsensus(results: readonly import("../transaction-recovery.js").EffectResult[]) {
  if (results.includes("mismatch")) return "disputed";
  return results.length && results.every((result) => result === "verified") ? "verified" : "unresolved";
}
