import { bitmapCapacity } from "./bitmap.js";
import { stale } from "./checkpoint.js";
import { checkedWrites, checkpointEntries, pageContext, type PageContext, type PagedRecoveryOptions } from "./checkpointDirectory.js";
import { createCoverage, getCoverageStatus, type CoverageStatus } from "./coverage.js";
import { ready, stageFinding, stateOf } from "./coverageState.js";
import { batchBounds } from "./cursor.js";
import { HistoryError } from "./errors.js";
import { FindingCache, findingReservation } from "./findingCache.js";
import type { PositionInterval } from "./intervals.js";
import { directoryBinding, snapshotClaim, type RecordPosition, type ResolvedCoverage } from "./manifest.js";
import { authenticate, commitPages, pageHeads, type PageProgress, type PagedApproval, type PagedCheckpoint } from "./pageCommit.js";
import { check, explicit, readPending, stageBatch, type Cancellation, type RecoverySession, type RecoverySummary } from "./recoverySession.js";
import { scanHistoricalStream } from "./stream.js";

export type PagedRecoverySummary = Omit<RecoverySummary, "checkpoint"> & { readonly checkpoint: PagedCheckpoint | null };
export interface PagedRecoverySession extends Pick<RecoverySession, "processBatch" | "close"> {
  getRecoverySummary(): PagedRecoverySummary;
  getCoverageStatus(claim: RecordPosition): Promise<CoverageStatus>;
  listMissingRanges(): AsyncIterableIterator<PositionInterval>;
  commitProgress(options?: Cancellation): Promise<PagedCheckpoint>;
}

function session(context: PageContext, initial: PagedCheckpoint | null): PagedRecoverySession {
  const { tracker, layout, caps, contextHash, limits } = context;
  const { partitionStart: start, partitionEndExclusive: end, partitionId, manifestRef } = layout;
  const state = stateOf(tracker);
  const store = checkedWrites(context.pages);
  let head = initial;
  let progress: PageProgress = initial ?? { root: null, nextPosition: start, retrievedRecords: 0n, verifiedRecords: 0n, readyRecords: 0n, disputedRecords: 0n };
  function install(next: PageProgress) {
    progress = next;
    state.verified = next.verifiedRecords;
    state.ready = next.readyRecords;
    state.disputed = next.disputedRecords;
    state.pagedRetrieved = next.retrievedRecords;
  }
  install(progress);
  let closed = false,
    busy = false,
    uncertain = false;
  function opened() {
    if (closed) stale("Paged session is closed");
  }
  function enter() {
    opened();
    if (busy) stale("Paged session is busy");
    busy = true;
  }
  async function exclusive<T>(work: () => Promise<T>) {
    enter();
    try {
      return await work();
    } finally {
      busy = false;
    }
  }

  function workingSet() {
    return new FindingCache(store, caps, start, end, contextHash, progress.root);
  }
  async function* gaps(): AsyncIterableIterator<PositionInterval> {
    enter();
    try {
      let next = start;
      for await (const [position, entry] of checkpointEntries(context, { ...progress, contextHash })) {
        if (!ready(entry)) continue;
        if (next < position) yield Object.freeze({ start: next, endExclusive: position });
        next = position + 1n;
      }
      if (next < end) yield Object.freeze({ start: next, endExclusive: end });
    } finally {
      busy = false;
    }
  }

  const result: PagedRecoverySession = {
    close() {
      if (busy) stale("Paged session is busy");
      closed = true;
    },
    getRecoverySummary() {
      opened();
      const { nextPosition, retrievedRecords, disputedRecords, readyRecords } = progress;
      return Object.freeze({
        manifestRef,
        partitionId,
        partitionStart: start,
        partitionEndExclusive: end,
        nextPosition,
        expectedRecords: end - start,
        retrievedRecords,
        missingRecords: end - start - retrievedRecords,
        disputedRecords,
        readyRecords,
        remainingRecords: end - start - readyRecords,
        complete: nextPosition === end,
        dirty: uncertain || progress.root !== (head?.root ?? null),
        checkpoint: head,
      });
    },
    listMissingRanges: gaps,
    getCoverageStatus(input) {
      return exclusive(async () => {
        const claim = snapshotClaim(input);
        const prior = (await workingSet().get(claim.position)).read(tracker, claim.position);
        const { draft } = stageFinding(tracker, claim.position, prior);
        const directory = directoryBinding(tracker.expected);
        if (directory) stateOf(draft).query = await directory.locate(claim.position);
        return getCoverageStatus(draft, claim);
      });
    },
    processBatch(source, options = {}) {
      return exclusive(async () => {
        if (uncertain) stale("Resolve the pending publication before processing more records");
        const { abortSignal } = options;
        check(abortSignal);
        // The cache belongs to this attempt. A failed batch leaves only unreachable blobs.
        const cache = workingSet();
        const read = async (p: bigint) => (await cache.get(p)).read(tracker, p);
        const next = progress.nextPosition;
        const pending: bigint[] = [];
        if (typeof source === "function" && next < end) {
          const segment = next - ((next - start) % BigInt(bitmapCapacity));
          const bounds = batchBounds(segment, end, next, layout.batchSize);
          for (let p = next; p < bounds.endPositionExclusive; p++) {
            check(abortSignal);
            const entry = await read(p);
            if (!entry || !ready(entry)) pending.push(p);
          }
        }
        const cancellation = abortSignal ? { abortSignal } : {};
        const input = typeof source === "function" ? readPending(layout, pending, source, cancellation) : explicit(source, layout.batchSize);
        const stream = scanHistoricalStream(
          input,
          tracker.policy,
          { ...cancellation, coverage: tracker.expected, limits },
          { recoveryBatch: typeof source === "function" ? "read" : "explicit", reservedBytes: findingReservation(caps) },
        );
        for await (const batch of stream) {
          const prior = new Map<bigint, bigint>();
          const staged = await stageBatch({ tracker, layout, next }, batch.results, abortSignal, async (p) => {
            const entry = await read(p);
            if (entry) prior.set(p, entry.revision);
            return entry;
          });
          // Group writes by absolute position, including repeat visits to the same row.
          for (const p of [...staged.entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
            check(abortSignal);
            const entry = staged.entries.get(p)!;
            if (entry.revision !== prior.get(p)) (await cache.get(p)).write(p, entry);
          }
          let position = staged.next;
          while (position < end) {
            check(abortSignal);
            const entry = await read(position);
            if (!entry || !ready(entry)) break;
            position++;
          }
          const root = await cache.flush();
          check(abortSignal);
          install({
            root,
            nextPosition: position,
            retrievedRecords: progress.retrievedRecords + BigInt(staged.added),
            verifiedRecords: staged.counters.verified,
            readyRecords: staged.counters.ready,
            disputedRecords: staged.counters.disputed,
          });
          return Object.freeze({ byteLength: batch.byteLength, results: staged.results });
        }
        check(abortSignal);
        return Object.freeze({ byteLength: 0, results: Object.freeze([]) });
      });
    },
    commitProgress(options = {}) {
      return exclusive(async () => {
        check(options.abortSignal);
        uncertain = true;
        head = await commitPages(context, head, progress, options);
        uncertain = false;
        return head;
      });
    },
  };
  return Object.freeze(result);
}

/** Only an internal coordinator holding an already authenticated head may reopen lazily. */
export async function openPagedSession(
  expected: ResolvedCoverage,
  options: PagedRecoveryOptions,
  approval?: PagedApproval,
  lazy = false,
  read: Cancellation = {},
) {
  const context = await pageContext(createCoverage(expected, options), options);
  const { head } = await pageHeads(context);
  if (!head) {
    if (approval !== undefined) stale("Missing paged checkpoint");
  } else {
    if (approval === undefined) stale("Existing paged checkpoint requires authenticated recovery");
    authenticate(head, approval);
    if (!lazy) {
      for await (const _ of checkpointEntries(context, head, read)) {
        /* validate the entire pinned snapshot */
      }
      if ((await pageHeads(context)).head?.digest !== head.digest) stale("Paged checkpoint changed during recovery");
    }
  }
  check(read.abortSignal);
  return session(context, head);
}

export function createPagedRecoverySession(expected: ResolvedCoverage, options: PagedRecoveryOptions) {
  return openPagedSession(expected, options);
}

export async function resumePagedRecovery(expected: ResolvedCoverage, options: PagedRecoveryOptions, approval: PagedApproval, read: Cancellation = {}) {
  if (typeof approval !== "function" && typeof approval !== "string") throw new HistoryError("MISSING_EVIDENCE", "Expected a trusted paged checkpoint");
  return openPagedSession(expected, options, approval, false, read);
}
