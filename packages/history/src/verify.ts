import { boundEvidence, boundInput, issueReceipt, type BoundInput } from "./coverageBinding.js";
import { HistoryError } from "./errors.js";
import { inspectEvidence, type HistoricalEvidence } from "./evidence.js";
import { addressBytes } from "./identity.js";
import { resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import {
  checkPositionClaim,
  deriveRecordPosition,
  lookupPosition,
  pageBinding,
  snapshotClaim,
  type ResolvedCoverage,
  type RecordPosition,
} from "./manifest.js";
import { validateVerificationPolicy } from "./policy.js";
import { checkSignatures, parseSignedMessage, sameBytes, type SignedMessage } from "./signatures.js";
import type { CanonicalRecordId, HistoricalRecord, HistoricalScope, VerificationPolicy, VerificationResult } from "./types.js";

export interface HistoricalVerificationOptions extends HistoricalEvidence {
  readonly limits?: Partial<VerificationLimits>;
  /** Optional independently authenticated H0.5 index for the exact record. */
  readonly position?: { readonly coverage: ResolvedCoverage; readonly claim: RecordPosition };
}

function inScope(id: CanonicalRecordId, scope: HistoricalScope) {
  return id.genesisHash === scope.genesisHash && id.programId === scope.programId && id.slot >= scope.startSlot && id.slot < scope.endSlotExclusive;
}

function match(id: CanonicalRecordId, tx: SignedMessage, indexed: boolean): VerificationResult["identity"] {
  if (tx.version !== id.transactionId.transactionVersion || !sameBytes(tx.signatures.subarray(0, 64), id.transactionId.bytes)) return "mismatched";
  const program = addressBytes(id.programId);
  const invokes = (index: number) => sameBytes(tx.accounts[index]!, program);
  const [outer] = id.instructionPath;
  if (outer === undefined) return tx.programs.some(invokes) || indexed ? "matched" : "unknown";
  const index = tx.programs[outer];
  if (index === undefined) return "mismatched";
  if (id.instructionPath.length === 1 && !invokes(index)) return "mismatched";
  // Inner calls and event ordinals are absent from the signed message.
  if (id.instructionPath.length > 1 || id.eventOrdinal !== undefined) return indexed ? "matched" : "unknown";
  return "matched";
}

function ready(result: Omit<VerificationResult, "dependency">) {
  const { policy, structure, identity, signature, inclusion, execution, sourceAgreement } = result;
  return (
    structure === "valid" &&
    identity === "matched" &&
    signature !== "invalid" &&
    signature !== "unsupported" &&
    (!policy.requireSignature || signature === "valid") &&
    inclusion !== "disputed" &&
    (!policy.requireInclusion || inclusion === "verified") &&
    execution !== "failed" &&
    (!policy.requireExecutionEvidence || execution === "successful") &&
    sourceAgreement !== "disputed" &&
    (!policy.requireIndependentEvidence || sourceAgreement === "agreed")
  );
}

/** Offline verification. The caller chooses the policy and trusted readers, never the archive. */
export async function verifyHistoricalRecord(
  input: HistoricalRecord,
  requirements: VerificationPolicy,
  options: HistoricalVerificationOptions = {},
): Promise<VerificationResult> {
  const policy = validateVerificationPolicy(requirements);
  const limits = resolveVerificationLimits(options.limits);
  const position = options.position;
  const coverage = position?.coverage;
  const { record, binding } = boundInput(input, limits, coverage);
  let claim: RecordPosition | undefined;
  if (position) {
    if (!coverage) throw new HistoryError("MISSING_EVIDENCE", "Missing position index");
    checkCoverageScope(policy.scope, coverage);
    if (pageBinding(coverage)) {
      const supplied = snapshotClaim(position.claim);
      const verify = prepareVerification(record, policy, boundEvidence(coverage, policy, options), limits, true, binding);
      claim = await lookupPosition(coverage, record.identity);
      checkPositionClaim(claim, supplied);
      return verify(claim);
    }
    claim = deriveRecordPosition(coverage, record.identity);
    checkPositionClaim(claim, position.claim);
  }
  return prepareVerification(record, policy, boundEvidence(coverage, policy, options), limits, !!claim, binding)(claim);
}

export function checkCoverageScope(scope: HistoricalScope, coverage: ResolvedCoverage) {
  if ((Object.keys(scope) as (keyof HistoricalScope)[]).some((key) => coverage.scope[key] !== scope[key]))
    throw new HistoryError("CONFLICTING_EVIDENCE", "Position scope differs from policy scope");
}

/** Consume evidence synchronously so a queued check never holds an RPC block. */
export function prepareVerification(
  record: HistoricalRecord,
  policy: VerificationPolicy,
  options: HistoricalEvidence,
  limits: VerificationLimits,
  indexed: boolean,
  binding: BoundInput | undefined,
  observationLimit?: number,
): (position: RecordPosition | undefined) => Promise<VerificationResult> {
  const id = record.identity;

  let structure: VerificationResult["structure"] = "valid";
  let identity: VerificationResult["identity"] = inScope(id, policy.scope) ? "unknown" : "mismatched";
  let signature: VerificationResult["signature"] = "unavailable";
  let tx: SignedMessage | undefined;
  const version = id.transactionId.transactionVersion;
  if (id.transactionId.scheme !== "ed25519" || (version !== "legacy" && version !== 0 && version !== 1)) {
    structure = "unsupported";
    signature = "unsupported";
  } else {
    try {
      tx = parseSignedMessage(record.transactionBytes);
    } catch (error) {
      if (!(error instanceof HistoryError)) throw error;
      if (error.code === "UNSUPPORTED_TRANSACTION_VERSION") {
        structure = "unsupported";
        signature = "unsupported";
      } else if (error.code === "INVALID_RECORD") structure = "invalid";
      else throw error;
    }
  }
  if (tx && identity !== "mismatched") identity = match(id, tx, indexed);

  const evidence = inspectEvidence(record, options, policy.requireExecutionEvidence, limits, observationLimit);
  return async (position) => {
    const result = {
      schemaVersion: 1,
      policy,
      structure,
      identity,
      signature: tx ? await checkSignatures(tx) : signature,
      ...evidence,
      archiveIntegrity: "unknown",
      coverage: "unknown",
    } as const;
    const verified: VerificationResult = Object.freeze({ ...result, dependency: ready(result) ? "ready" : "blocked" });
    if (binding && position) await issueReceipt(binding, position.position, verified);
    return verified;
  };
}
