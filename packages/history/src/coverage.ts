export { coverageCost } from "./adaptiveCoverage.js";
import { bitmapCapacity, PackedBitmap } from "./bitmap.js";
import { indexedFrame, receiptOf, registerCoverage } from "./coverageBinding.js";
import { ready, retrievedEntry, stateOf, states, type Entry } from "./coverageState.js";
import { HistoryError } from "./errors.js";
import type { HistoricalEvidence } from "./evidence.js";
import { MissingIntervals } from "./intervals.js";
import { assertWithinLimit } from "./limits.js";
import { acceptedManifest, directoryBinding, coverageView, rangeAt, type RecordPosition, type ResolvedCoverage } from "./manifest.js";
import { createVerificationPolicy, validateVerificationPolicy } from "./policy.js";
import { checkedReader, checkProviderNetwork } from "./providers.js";
import { checkCoverageScope } from "./verify.js";
import type { DependencyStatus, HistoricalAvailability, HistoricalRecord, RecordStatus, VerificationPolicy, VerificationResult } from "./types.js";

export { bitmapCapacity, PackedBitmap } from "./bitmap.js";
export { MissingIntervals, type PositionInterval } from "./intervals.js";
export { CoveragePartitions, type PartitionInfo, type SegmentStore } from "./partitions.js";
export type { CoverageSegment, SegmentAddress, SegmentRepresentation, SegmentSnapshot } from "./segments.js";

export interface CoverageOptions extends Pick<HistoricalEvidence, "trustedReaders" | "providerSet"> {
  readonly policy?: VerificationPolicy;
}

export interface Coverage {
  /** Use this index on single, streaming and checkpointed checks. */
  readonly expected: ResolvedCoverage;
  readonly policy: VerificationPolicy;
}

export interface SlotStatus {
  readonly slot: bigint;
  readonly availability: HistoricalAvailability;
}
export interface CoverageStatus extends SlotStatus, RecordPosition {
  readonly retrieved: boolean;
  readonly record: RecordStatus;
  readonly dependency: DependencyStatus;
}
export interface CoverageSummary {
  readonly manifestRef: string;
  readonly expectedRecords: bigint | null;
  readonly knownRecords: bigint;
  readonly missingRecords: bigint;
  readonly retrievedRecords: bigint;
  readonly verifiedRecords: bigint;
  readonly disputedRecords: bigint;
  readonly readyRecords: bigint;
  readonly blockedRecords: bigint;
  readonly slots: Readonly<Record<HistoricalAvailability, bigint>>;
  readonly complete: boolean;
}

function availability(status: HistoricalAvailability | "missing"): HistoricalAvailability {
  return status === "missing" ? "unavailable" : status;
}

/** Start with an accepted window. Counts reserve space but never prove retrieval. */
export function createCoverage(expected: ResolvedCoverage, options: CoverageOptions = {}): Coverage {
  const manifest = acceptedManifest(expected);
  const { view, limits } = coverageView(expected);
  const policy = options.policy === undefined ? createVerificationPolicy(view.scope) : validateVerificationPolicy(options.policy);
  checkCoverageScope(policy.scope, view);
  const { providerSet, trustedReaders } = options;
  if (providerSet !== undefined) {
    if (trustedReaders !== undefined) throw new HistoryError("INVALID_POLICY", "Choose one provider trust configuration");
    checkProviderNetwork(providerSet, view.scope.genesisHash);
    registerCoverage(view, { policy, providerSet });
  } else {
    const readers = new Map(trustedReaders);
    for (const [reader, group] of readers) {
      if (checkedReader(reader, group).genesisHash !== view.scope.genesisHash)
        throw new HistoryError("NETWORK_MISMATCH", "Trusted reader targets another network");
    }
    registerCoverage(view, { policy, trustedReaders: readers });
  }
  const directory = directoryBinding(expected);
  const slots = directory ? { ...directory.slots } : { unknown: 0n, skipped: 0n, unavailable: 0n, "verified-empty": 0n, available: 0n };
  let known = directory?.known ?? 0n;
  for (const range of manifest.ranges) {
    slots[availability(range.status)] += range.endSlotExclusive - range.startSlot;
    if ("blocks" in range) for (const block of range.blocks) known += block.expectedRecords;
  }
  const coverage = Object.freeze({ expected: view, policy });
  states.set(coverage, { limits, slots: Object.freeze(slots), known, entries: new Map(), verified: 0n, disputed: 0n, ready: 0n });
  return coverage;
}

function locate(coverage: Coverage, claim: RecordPosition) {
  if (!claim || typeof claim !== "object") throw new HistoryError("INVALID_RECORD", "Expected a record position");
  const { expected } = coverage;
  const position = Object.getOwnPropertyDescriptor(claim, "position")?.value;
  const ref = Object.getOwnPropertyDescriptor(claim, "manifestRef")?.value;
  if (ref !== acceptedManifest(expected).manifestRef) throw new HistoryError("CONFLICTING_EVIDENCE", "Manifest reference differs from coverage");
  if (typeof position !== "bigint" || position < 0n || position >= 1n << 64n) throw new HistoryError("INVALID_RECORD", "Invalid coverage position");
  let low = 0,
    high = expected.positions.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (expected.positions[mid]!.endPositionExclusive <= position) low = mid + 1;
    else high = mid;
  }
  const state = stateOf(coverage);
  const range = expected.positions[low] ?? state.entries.get(position)?.location ?? state.query;
  if (!range) {
    if (directoryBinding(expected)) throw new HistoryError("MISSING_EVIDENCE", "Read directory positions through the asynchronous tracker");
    if (expected.status === "unknown") throw new HistoryError("MISSING_EVIDENCE", "Position beyond resolved prefix");
    throw new HistoryError("INVALID_RECORD", "Position outside expected coverage");
  }
  return { manifestRef: ref as string, position, slot: range.slot, availability: availability(range.status) };
}

function status(location: ReturnType<typeof locate>, entry?: Entry): CoverageStatus {
  return Object.freeze({
    ...location,
    retrieved: !!entry,
    record: !entry ? "missing" : entry.disputed ? "disputed" : entry.verified ? "verified" : "retrieved",
    dependency: entry && ready(entry) ? "ready" : "blocked",
  });
}

export function getCoverageStatus(coverage: Coverage, query: RecordPosition): CoverageStatus;
export function getCoverageStatus(coverage: Coverage, query: { readonly slot: bigint }): SlotStatus;
export function getCoverageStatus(coverage: Coverage, query: RecordPosition | { readonly slot: bigint }) {
  const state = stateOf(coverage);
  if (!query || typeof query !== "object") throw new HistoryError("INVALID_RECORD", "Expected a slot or record position");
  if ("position" in query) {
    const location = locate(coverage, query);
    return status(location, state.entries.get(location.position));
  }
  const slot = Object.getOwnPropertyDescriptor(query, "slot")?.value;
  const manifest = acceptedManifest(coverage.expected);
  if (typeof slot !== "bigint" || slot < manifest.scope.startSlot || slot >= manifest.scope.endSlotExclusive)
    throw new HistoryError("INVALID_RECORD", "Slot outside expected coverage");
  if (directoryBinding(coverage.expected)) throw new HistoryError("MISSING_EVIDENCE", "Read directory slots with blockAt");
  return Object.freeze({ slot, availability: availability(rangeAt(manifest.ranges, slot).status) });
}

// All state changes after hashing are synchronous. Count the net change so
// a replay or a late dispute cannot double count a position.
function update(coverage: Coverage, claim: RecordPosition, change: (entry: Entry) => void, expectedPosition?: bigint) {
  const state = stateOf(coverage);
  const location = locate(coverage, claim);
  if (expectedPosition !== undefined && location.position !== expectedPosition)
    throw new HistoryError("CONFLICTING_EVIDENCE", "Verification belongs to another position");
  const entry = state.entries.get(location.position);
  if (!entry) throw new HistoryError("MISSING_EVIDENCE", "Retrieve the indexed record before updating its status");
  const before = { ...entry };
  change(entry);
  if (entry.disputed || entry.execution === "failed") entry.verified = false;
  if ((Object.keys(entry) as (keyof Entry)[]).some((key) => entry[key] !== before[key])) entry.revision++;
  state.ready += BigInt(ready(entry)) - BigInt(ready(before));
  state.verified += BigInt(entry.verified) - BigInt(before.verified);
  state.disputed += BigInt(entry.disputed) - BigInt(before.disputed);
  return status(location, entry);
}

/** Snapshot a canonical frame. Only its digest and compact findings survive. */
export async function markRetrieved(coverage: Coverage, input: HistoricalRecord | Uint8Array): Promise<RecordPosition> {
  const state = stateOf(coverage);
  const { claim, digest } = await indexedFrame(coverage.expected, input, state.limits);
  const directory = directoryBinding(coverage.expected);
  const location = directory ? await directory.locate(claim.position) : undefined;
  const prior = state.entries.get(claim.position);
  if (prior) {
    if (prior.digest !== digest) markDisputed(coverage, claim);
  } else {
    assertWithinLimit("maxIntervals", state.entries.size + 1, state.limits);
    const entry = retrievedEntry(digest);
    if (location) entry.location = location;
    state.entries.set(claim.position, entry);
  }
  return claim;
}

/** Explicit disputes and host holds are sticky within this tracker. */
export function markDisputed(coverage: Coverage, claim: RecordPosition): CoverageStatus {
  return update(coverage, claim, (entry) => {
    entry.disputed = true;
  });
}
export function markBlocked(coverage: Coverage, claim: RecordPosition): CoverageStatus {
  return update(coverage, claim, (entry) => {
    entry.blocked = true;
  });
}

/** Apply only the original result of an indexed verification on this tracker. */
export function applyVerificationResult(coverage: Coverage, claim: RecordPosition, result: VerificationResult): CoverageStatus {
  const receipt = receiptOf(result);
  if (!receipt) throw new HistoryError("MISSING_EVIDENCE", "Expected an original coverage-bound verification result");
  if (receipt.coverage !== coverage.expected) throw new HistoryError("CONFLICTING_EVIDENCE", "Verification belongs to another tracker");
  return update(
    coverage,
    claim,
    (entry) => {
      if (entry.disputed) return;
      if (receipt.digest !== entry.digest || result.sourceAgreement === "disputed" || result.inclusion === "disputed") {
        entry.disputed = true;
        return;
      }
      if (result.execution !== "unknown") {
        if (entry.execution !== "unknown" && entry.execution !== result.execution) entry.disputed = true;
        entry.execution = result.execution;
      }
      for (const provider of result.sourceReport?.providers ?? []) {
        if (provider.status !== "available") continue;
        if (
          (entry.transactionsHash !== undefined && entry.transactionsHash !== provider.transactionsHash) ||
          (entry.parentSlot !== undefined && provider.parentSlot !== null && entry.parentSlot !== provider.parentSlot) ||
          (entry.previousBlockhash !== undefined && provider.previousBlockhash !== null && entry.previousBlockhash !== provider.previousBlockhash)
        )
          entry.disputed = true;
        entry.transactionsHash = provider.transactionsHash;
        if (provider.parentSlot !== null) entry.parentSlot = provider.parentSlot;
        if (provider.previousBlockhash !== null) entry.previousBlockhash = provider.previousBlockhash;
      }
      if (result.dependency === "ready") entry.verified = true;
    },
    receipt.position,
  );
}

export function isCoverageComplete(coverage: Coverage) {
  const state = stateOf(coverage);
  return coverage.expected.status === "known" && state.ready === coverage.expected.expectedRecords;
}

function knownWindow(coverage: Coverage) {
  const state = stateOf(coverage);
  if (coverage.expected.status !== "known") throw new HistoryError("MISSING_EVIDENCE", "Cannot enumerate gaps across an unresolved manifest");
  return state;
}

/** Snapshot one segment of the retrieval backlog without materializing other segments. */
export function getMissingBitmap(coverage: Coverage, segmentIndex: bigint): PackedBitmap {
  const state = knownWindow(coverage);
  const width = BigInt(bitmapCapacity);
  if (typeof segmentIndex !== "bigint" || segmentIndex < 0n || segmentIndex >= (state.known + width - 1n) / width)
    throw new HistoryError("INVALID_RECORD", "Segment outside expected coverage", { field: "segmentIndex" });
  const start = segmentIndex * width;
  const end = start + width < state.known ? start + width : state.known;
  const missing = new PackedBitmap(Number(end - start));
  missing.addRange(0, missing.validPositions);
  for (const position of state.entries.keys()) {
    if (position >= start && position < end) missing.remove(Number(position - start));
  }
  return missing;
}

/** Detached retrieval backlog. A disputed or blocked record can already be present. */
export function getMissingIntervals(coverage: Coverage): MissingIntervals {
  const state = knownWindow(coverage);
  const missing = new MissingIntervals(state.limits);
  // Sort only retrieved keys. Walking the gaps in order avoids transient splits
  // that could exceed the interval budget even when the final answer fits.
  let next = 0n;
  for (const position of [...state.entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (next < position) missing.addRange(next, position);
    next = position + 1n;
  }
  if (next < state.known) missing.addRange(next, state.known);
  return missing;
}

export function getCoverageSummary(coverage: Coverage): CoverageSummary {
  const state = stateOf(coverage);
  const retrieved = state.pagedRetrieved ?? BigInt(state.entries.size);
  return Object.freeze({
    manifestRef: acceptedManifest(coverage.expected).manifestRef,
    expectedRecords: coverage.expected.status === "known" ? coverage.expected.expectedRecords : null,
    knownRecords: state.known,
    missingRecords: state.known - retrieved,
    retrievedRecords: retrieved,
    verifiedRecords: state.verified,
    disputedRecords: state.disputed,
    readyRecords: state.ready,
    blockedRecords: state.known - state.ready,
    slots: state.slots,
    complete: isCoverageComplete(coverage),
  });
}
