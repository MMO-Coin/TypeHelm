import { stale } from "./checkpoint.js";
import {
  applyVerificationResult,
  createCoverage,
  getCoverageStatus,
  getCoverageSummary,
  markBlocked,
  markDisputed,
  type CoverageOptions,
  type CoverageStatus,
  type CoverageSummary,
} from "./coverage.js";
import { indexedFrame } from "./coverageBinding.js";
import { retrievedEntry, stageFinding, stateOf } from "./coverageState.js";
import { createCoverageCursor, type CoverageCursorOptions } from "./cursor.js";
import { hashFields } from "./digest.js";
import { HistoryError } from "./errors.js";
import { FindingCache, findingLimits, type FindingLimits } from "./findingCache.js";
import { directoryBinding, snapshotClaim, type RecordPosition, type ResolvedCoverage } from "./manifest.js";
import type { HistoricalRecord, VerificationPolicy, VerificationResult } from "./types.js";

/** Content-addressed immutable storage. Read exactly the requested size or reject.
 * Writes of identical content are idempotent. Reject failed writes. */
export interface FindingStore {
  /** Changes on offline reclamation so an older session cannot publish swept pages. */
  maintenanceEpoch?(): string;
  read(digest: string, expectedBytes: number): Uint8Array | null | Promise<Uint8Array | null>;
  write(digest: string, bytes: Uint8Array): void | Promise<void>;
}

export interface PagedCoverageOptions extends CoverageOptions, Pick<CoverageCursorOptions, "partitionCount" | "partitionId" | "evidenceRef"> {
  readonly store: FindingStore;
  readonly limits?: Partial<FindingLimits>;
}

export interface PagedCoverage {
  readonly expected: ResolvedCoverage;
  readonly policy: VerificationPolicy;
  markRetrieved(input: HistoricalRecord | Uint8Array): Promise<RecordPosition>;
  markDisputed(claim: RecordPosition): Promise<CoverageStatus>;
  markBlocked(claim: RecordPosition): Promise<CoverageStatus>;
  applyVerificationResult(claim: RecordPosition, result: VerificationResult): Promise<CoverageStatus>;
  getCoverageStatus(claim: RecordPosition): Promise<CoverageStatus>;
  /** Same manifest-wide counts as a fresh P1 tracker updated only in this partition. */
  getCoverageSummary(): CoverageSummary;
  stats(): ReturnType<FindingCache["stats"]>;
  /** Return the current storage root. This does not publish a recovery checkpoint. */
  flush(): Promise<string | null>;
}

/** A new tracker starts empty. No store-supplied head can establish verified history. */
export async function createPagedCoverage(expected: ResolvedCoverage, options: PagedCoverageOptions): Promise<PagedCoverage> {
  const store = options?.store;
  if (!store || typeof store.read !== "function" || typeof store.write !== "function")
    throw new HistoryError("INVALID_CHECKPOINT_STORE", "Expected a finding store");
  const tracker = createCoverage(expected, options);
  const host = stateOf(tracker).limits;
  const limits = findingLimits(host, options.limits);
  const { partitionCount, partitionId, evidenceRef } = options;
  const layout = await createCoverageCursor(tracker, { partitionCount, partitionId, evidenceRef });
  const context = await hashFields(["THFP/context/1", layout.operationId, limits.maxPhysicalPageBytes]);
  const cache = new FindingCache(store, limits, layout.partitionStart, layout.partitionEndExclusive, context);
  let busy = false;
  async function exclusive<T>(operation: () => Promise<T>) {
    if (busy) stale("Paged coverage operation already in progress");
    busy = true;
    try {
      return await operation();
    } finally {
      busy = false;
    }
  }

  async function visit(input: RecordPosition, action: "read" | "retrieve" | "block" | "dispute" | "apply", digest?: string, result?: VerificationResult) {
    const claim = snapshotClaim(input);
    if (claim.manifestRef !== layout.manifestRef) throw new HistoryError("CONFLICTING_EVIDENCE", "Manifest reference differs from coverage");
    const p = claim.position;
    const page = await cache.get(p);
    const prior = page.read(tracker, p);
    const staged = stageFinding(tracker, p, prior);
    const { draft, entries } = staged;
    const directory = directoryBinding(tracker.expected);
    if (directory) stateOf(draft).query = await directory.locate(p);
    if (action === "retrieve") {
      if (!prior) entries.set(p, retrievedEntry(digest!));
      else if (prior.digest !== digest) markDisputed(draft, claim);
    } else if (action === "block") markBlocked(draft, claim);
    else if (action === "dispute") markDisputed(draft, claim);
    else if (action === "apply") applyVerificationResult(draft, claim, result!);
    const status = getCoverageStatus(draft, claim);
    const entry = entries.get(p);
    if (entry && entry.revision !== prior?.revision) {
      page.write(p, entry);
      staged.commit();
    }
    return status;
  }

  const paged: PagedCoverage = {
    expected: tracker.expected,
    policy: tracker.policy,
    markRetrieved: (input) =>
      exclusive(async () => {
        const { claim, digest } = await indexedFrame(tracker.expected, input, host);
        await visit(claim, "retrieve", digest);
        return claim;
      }),
    markBlocked: (claim) => exclusive(() => visit(claim, "block")),
    markDisputed: (claim) => exclusive(() => visit(claim, "dispute")),
    applyVerificationResult: (claim, result) => exclusive(() => visit(claim, "apply", undefined, result)),
    getCoverageStatus: (claim) => exclusive(() => visit(claim, "read")),
    getCoverageSummary: () => getCoverageSummary(tracker),
    stats: () => cache.stats(),
    flush: () => exclusive(() => cache.flush()),
  };
  return Object.freeze(paged);
}
