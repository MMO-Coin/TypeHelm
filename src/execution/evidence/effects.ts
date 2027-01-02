import type { BusinessOperation } from "../operation.js";
import type { EconomicPlan } from "../effects/types.js";
import { checkEconomicObservation } from "../effects/verification.js";
import { getAddressDecoder, isAddress, isWritableRole } from "@solana/kit";
import { decodeClaim } from "../../proofs/history.js";
import { isU64 } from "../../proofs/metadata.js";
import { reconstructProofSession, type SessionHistoryRecord } from "../../proofs/session-history.js";
import type { HistoricalTransaction } from "../../transactions/read.js";
import type { TransactionIntent } from "../transaction-budget.js";
import { assessRecord, economicConsensus } from "./consensus.js";
import type { AccountChange, EffectQuery, EvidenceReaders, ObservedEconomicEffects, ProofEvidence } from "./types.js";

function validValue(value: unknown) {
  return isU64(value) || (typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
}

export function checkChanges(changes: readonly AccountChange[]) {
  if (
    !Array.isArray(changes) ||
    !changes.length ||
    changes.length > 256 ||
    new Set(changes.map((c) => c.address)).size !== changes.length ||
    !changes.every(
      (c) =>
        typeof c.address === "string" &&
        isAddress(c.address) &&
        validValue(c.before) &&
        validValue(c.after) &&
        typeof c.before === typeof c.after &&
        c.before !== c.after,
    )
  )
    throw new TypeError("Expected distinct account changes");
}

// Every row refers to one economic action. Repeated observations never add amounts.
export function checkEffects(
  tx: HistoricalTransaction,
  intent: TransactionIntent,
  query: EffectQuery,
  expected: readonly AccountChange[],
  rows: readonly ObservedEconomicEffects[],
  economic?: EconomicPlan,
) {
  if (!Array.isArray(rows) || !rows.length) return "unresolved";
  const writable = new Set(tx.instructions.flatMap((ix) => ix.accounts?.filter((a) => isWritableRole(a.role)).map((a) => a.address) ?? []));
  writable.add(tx.feePayer);
  for (const row of rows) {
    if (
      !row ||
      row.signature !== query.signature ||
      row.slot !== query.slot ||
      row.operationId !== query.operationId ||
      row.blockHash !== query.blockHash ||
      row.transactionIndex !== query.transactionIndex ||
      row.authority !== intent.authority ||
      row.authorityGeneration !== intent.authorityGeneration ||
      row.beneficiary !== intent.beneficiary ||
      !Array.isArray(row.changes) ||
      row.changes.length !== expected.length
    )
      return "disputed";
    const observed = new Map<AccountChange["address"], AccountChange>(row.changes.map((c: AccountChange) => [c.address, c] as const));
    for (const { address, before, after } of expected) {
      const change = observed.get(address);
      if (!writable.has(address) || !change || change.before !== before || change.after !== after) return "disputed";
    }
  }
  return economic ? economicConsensus(rows.map((row) => checkEconomicObservation(tx, economic, row.economic))) : "verified";
}

/** Reconstruct only the signed instruction selected by the application. */
export async function checkProof(
  tx: HistoricalTransaction,
  intent: TransactionIntent,
  query: EffectQuery,
  proof: ProofEvidence,
  readers: EvidenceReaders,
  manifestRef: string,
  signal: AbortSignal,
  operation?: BusinessOperation,
) {
  const { instructionIndex } = proof;
  if (!Number.isSafeInteger(instructionIndex) || instructionIndex < 0 || tx.instructions[instructionIndex]?.programAddress !== intent.programAddress)
    return "disputed";
  const archive = "archive" in proof ? proof.archive : undefined;
  if (archive && (archive.genesisHash !== intent.genesisHash || archive.signature !== tx.signature || archive.instructionIndex !== instructionIndex))
    return "disputed";
  const claim = await decodeClaim(tx, instructionIndex, "evidence", archive);
  if (!claim || claim.route !== proof.route || claim.authority !== intent.authority) return "disputed";
  if (operation?.action === "proof-claim") {
    if (claim.record !== operation.subject || claim.authority !== operation.beneficiary) return "disputed";
    const snapshot = "archives" in proof ? proof.archives.find((a) => a.signature === tx.signature && a.instructionIndex === instructionIndex) : archive;
    if (!snapshot?.context.records.length) return "unresolved";
    if (snapshot.context.expected.checkpointSequence !== operation.nonce || getAddressDecoder().decode(snapshot.context.records[0].market) !== operation.scope)
      return "disputed";
  }
  if (!("anchor" in proof)) return claim.reconstruction === "verified" ? "verified" : "unresolved";
  const { anchor, positions, archives } = proof;
  if (
    anchor.programAddress !== intent.programAddress ||
    anchor.expectedGenesisHash !== intent.genesisHash ||
    anchor.route !== claim.route ||
    anchor.authority !== intent.authority ||
    anchor.session !== claim.session ||
    anchor.funder !== claim.funder
  )
    return "disputed";
  const last = positions.at(-1);
  if (!last || !positions.some((p) => p.signature === tx.signature && p.instructionIndex === instructionIndex)) return "unresolved";
  if (
    last.signature !== tx.signature ||
    last.instructionIndex !== instructionIndex ||
    last.slot !== tx.slot ||
    last.blockHash !== query.blockHash ||
    last.transactionIndex !== query.transactionIndex
  )
    return "disputed";
  const verifyRecord = async (record: SessionHistoryRecord) => {
    const evidence = await readers.verifyRecord(structuredClone(record), signal);
    if (!evidence) throw Error("Missing segment evidence");
    const assessment = assessRecord(record, evidence, manifestRef, "succeeded");
    if (assessment.status === "disputed") throw Object.assign(Error("Conflicting segment"), { code: "CONFLICTING_EVIDENCE" });
    if (assessment.coverage !== "complete" || assessment.status !== "independent") throw Error("Incomplete segment evidence");
    return evidence.verification;
  };
  const result = await reconstructProofSession(readers.rpc, anchor, positions, { archives, verifyRecord, abortSignal: signal });
  if (result.status === "invalid" || result.status === "disputed") return "disputed";
  return result.status === "verified" ? "verified" : "unresolved";
}
