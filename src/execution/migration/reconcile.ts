import { isU64 } from "../../proofs/metadata.js";
import { requirePlan, seal, validDigest } from "./inspect.js";
import type { ExecutionMigration, MigrationEntry, MigrationReader } from "./types.js";

/** The host verifies the original transaction and its effects against authoritative history. */
export async function reconcileExecutionMigration(plan: ExecutionMigration, read: MigrationReader) {
  requirePlan(plan);
  const entries: MigrationEntry[] = [];
  for (const row of plan.entries) {
    const { signature, beneficiary, operationId } = row;
    if (!signature || !operationId || !beneficiary || !["reconcile", "verify-effects", "verify-failure"].includes(row.decision)) {
      entries.push(row);
      continue;
    }
    let next = row;
    try {
      const result = await read(Object.freeze({ signature, beneficiary, operationId }));
      if (result) {
        const { signature: sig, operationId: id, beneficiary: owner, status, level, coverage, commitment, feeLamports, receiptDigest } = result;
        if (sig !== signature || id !== operationId || owner !== beneficiary || status === "disputed" || coverage === "disputed") {
          next = { ...row, decision: "disputed" };
        } else if (
          commitment === "finalized" &&
          coverage === "complete" &&
          (level === "E4" || level === "E5" || (status === "failed" && level === "E3")) &&
          (status === "verified" || status === "failed") &&
          validDigest(receiptDigest) &&
          isU64(feeLamports)
        ) {
          const conflict =
            (row.status === "failed" && status === "verified") ||
            (["confirmed", "finalized"].includes(row.status) && status === "failed") ||
            (row.feeLamports !== undefined && row.feeLamports !== feeLamports.toString());
          next = {
            ...row,
            decision: conflict ? "disputed" : status,
            verifiedReceiptDigest: receiptDigest,
            feeLamports: row.feeLamports ?? feeLamports.toString(),
          };
        }
      }
    } catch {
      // Missing history or an unavailable reader leaves the original hold intact.
    }
    entries.push(next);
  }
  return seal(plan.sourceDigest, entries);
}
