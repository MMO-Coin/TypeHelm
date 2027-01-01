import { canonicalFrame, frameIdentity, verificationInput } from "./canonical.js";
import { sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import type { HistoricalEvidence } from "./evidence.js";
import type { VerificationLimits } from "./limits.js";
import { lookupPosition, type ResolvedCoverage } from "./manifest.js";
import type { HistoricalRecord, VerificationPolicy, VerificationResult } from "./types.js";

type Trust = Pick<HistoricalEvidence, "providerSet" | "trustedReaders">;
interface Binding extends Trust {
  readonly policy: VerificationPolicy;
}
interface Receipt {
  readonly coverage: ResolvedCoverage;
  readonly position: bigint;
  readonly digest: string;
}

// Only a tracker's private view opts into receipts. Ordinary P0 reports,
// serialized results and checkpoint bytes stay unchanged.
const bindings = new WeakMap<ResolvedCoverage, Binding>();
const receipts = new WeakMap<VerificationResult, Receipt>();

export function registerCoverage(view: ResolvedCoverage, binding: Binding) {
  bindings.set(view, binding);
}
export function receiptOf(result: VerificationResult) {
  return receipts.get(result);
}

/** Resolve a snapshot against the tracker's own index before recording retrieval. */
export async function indexedFrame(expected: ResolvedCoverage, input: HistoricalRecord | Uint8Array, limits: VerificationLimits) {
  const frame = canonicalFrame(input, limits);
  const found = lookupPosition(expected, frameIdentity(frame, limits));
  const claim = found instanceof Promise ? await found : found;
  return { claim, digest: await sha256(frame) };
}

export interface BoundInput {
  readonly coverage: ResolvedCoverage;
  readonly frame: Uint8Array;
}
export function boundInput(
  input: HistoricalRecord | Uint8Array,
  limits: VerificationLimits,
  coverage?: ResolvedCoverage,
): ReturnType<typeof verificationInput> & { binding?: BoundInput } {
  if (!coverage || !bindings.has(coverage)) return verificationInput(input, limits);
  const frame = canonicalFrame(input, limits);
  return { ...verificationInput(frame, limits, true), binding: { coverage, frame } };
}

// Resolve trust before opening a stream so its checkpoint context and
// verifier use the same readers, even when the caller omits them.
export function boundEvidence(coverage: ResolvedCoverage | undefined, policy: VerificationPolicy, input: HistoricalEvidence): HistoricalEvidence {
  const binding = coverage && bindings.get(coverage);
  if (!binding) return input;
  const { trustedReaders, providerSet } = binding;
  const pinned = binding.policy;
  // The resolved index already checks the scope. Compare all policy flags.
  if (
    policy.version !== pinned.version ||
    policy.requireSignature !== pinned.requireSignature ||
    policy.requireInclusion !== pinned.requireInclusion ||
    policy.requireExecutionEvidence !== pinned.requireExecutionEvidence ||
    policy.requireIndependentEvidence !== pinned.requireIndependentEvidence
  )
    throw new HistoryError("INVALID_POLICY", "Verification policy differs from coverage policy");
  if (input.providerSet && input.providerSet !== providerSet) throw new HistoryError("INVALID_POLICY", "Provider set differs from coverage configuration");
  if (input.trustedReaders?.size) {
    if (input.trustedReaders.size !== trustedReaders?.size) throw new HistoryError("INVALID_POLICY", "Reader set differs from coverage configuration");
    for (const [reader, group] of input.trustedReaders)
      if (trustedReaders.get(reader) !== group) throw new HistoryError("INVALID_POLICY", "Reader group differs from coverage configuration");
  }
  return {
    ...(providerSet ? { providerSet } : { trustedReaders: trustedReaders! }),
    ...(input.observations !== undefined ? { observations: input.observations } : {}),
  };
}

export async function issueReceipt(binding: BoundInput, position: bigint, result: VerificationResult) {
  receipts.set(result, { coverage: binding.coverage, position, digest: await sha256(binding.frame) });
}
