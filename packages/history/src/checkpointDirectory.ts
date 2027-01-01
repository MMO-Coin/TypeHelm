import { bindEntry } from "./coverageCheckpoint.js";
import { directoryBinding } from "./manifest.js";
import { stale } from "./checkpoint.js";
import type { Coverage } from "./coverage.js";
import { ready, stateOf, type Entry } from "./coverageState.js";
import { createCoverageCursor, type CoverageCursor } from "./cursor.js";
import { hashFields } from "./digest.js";
import { HistoryError } from "./errors.js";
import { findingLimits, findingReservation, findingScratch, type FindingLimits } from "./findingCache.js";
import { FindingDirectory, loadFindingBlob, nodeBytes } from "./findingDirectory.js";
import { FindingPage, pageCapacity, pageShape } from "./findingPage.js";
import type { FindingStore } from "./findingStore.js";
import { assertWithinLimit, type VerificationLimits } from "./limits.js";
import type { PageProgress } from "./pageCommit.js";
import { storeError, type CoverageStore } from "./persistence.js";
import type { RecoveryOptions } from "./recoverySession.js";
import type { HistoricalReadOptions } from "./rpc.js";

export interface PagedStorage {
  readonly store: FindingStore;
  readonly limits?: Partial<FindingLimits>;
}
export interface PagedRecoveryOptions extends RecoveryOptions {
  readonly paged: PagedStorage;
}

export interface PageContext {
  readonly tracker: Coverage;
  readonly store: CoverageStore;
  readonly pages: FindingStore;
  readonly layout: CoverageCursor;
  readonly contextHash: string;
  readonly limits: VerificationLimits;
  readonly caps: FindingLimits;
  readonly epoch: string | undefined;
}

export function pagedWorkerBytes(host: VerificationLimits, caps: FindingLimits) {
  // Compact heads are bounded independently of the size of legacy checkpoint images.
  const extraPath = 16 * nodeBytes;
  const scratch = findingScratch(caps.maxPhysicalPageBytes) + extraPath;
  if (scratch > caps.maxTemporaryBytes)
    throw new HistoryError("LIMIT_EXCEEDED", "Checkpoint traversal exceeds scratch limit", {
      field: "maxTemporaryBytes",
      actual: scratch,
      allowed: caps.maxTemporaryBytes,
    });
  const bytes = findingReservation(caps) + Math.max(host.maxBatchBytes, extraPath + 3 * Math.min(host.maxCheckpointBytes, 1024));
  assertWithinLimit("maxInFlightBytes", bytes, host);
  return bytes;
}

/** Verify the staged delta again immediately before publishing. This catches a lost
 * write between batch completion and commit without scanning unchanged subtrees. */
export async function checkChanges(context: PageContext, previous: string | null, root: string | null, read: HistoricalReadOptions) {
  const { layout, caps, pages, contextHash } = context;
  const start = layout.partitionStart,
    end = layout.partitionEndExclusive;
  const width = pageCapacity(caps.maxPhysicalPageBytes);
  const directory = new FindingDirectory(pages, (end - start + width - 1n) / width, root);
  const shape = (i: bigint) => pageShape(start, end, width, i);
  for await (const saved of directory.walk(
    () => {
      if (read.abortSignal?.aborted) throw new HistoryError("ABORTED", "Page validation cancelled");
    },
    (i) => shape(i).size,
    previous,
  )) {
    new FindingPage(shape(saved.index), contextHash, saved);
  }
}

export async function pageContext(tracker: Coverage, options: PagedRecoveryOptions): Promise<PageContext> {
  const { store, paged } = options;
  const pages = paged?.store;
  if (typeof pages?.read !== "function" || typeof pages.write !== "function" || typeof store?.load !== "function" || typeof store.commit !== "function")
    storeError("Expected finding storage and atomic publication slots");
  const host = stateOf(tracker).limits;
  const limits = Object.freeze({ ...host, maxCheckpointBytes: Math.min(1024, host.maxCheckpointBytes) });
  const caps = findingLimits(limits, paged.limits);
  pagedWorkerBytes(limits, caps);
  const layout = await createCoverageCursor(tracker, options);
  const contextHash = await hashFields(["THFP/context/1", layout.operationId, caps.maxPhysicalPageBytes]);
  return { tracker, store, pages, layout, contextHash, limits, caps, epoch: pages.maintenanceEpoch?.() };
}

/** Verify each staged object before linking it. Unchanged paths require no writes. */
export function checkedWrites(store: FindingStore): FindingStore {
  return {
    read: (digest, size) => store.read(digest, size),
    async write(digest, bytes) {
      const size = bytes.length;
      await store.write(digest, bytes);
      await loadFindingBlob(store, digest, size);
    },
  };
}

/** Stream in absolute order and validate every counter against authenticated findings. */
export async function* checkpointEntries(
  context: PageContext,
  head: PageProgress & { readonly contextHash: string },
  read: HistoricalReadOptions = {},
  keep?: (digest: string) => void | Promise<void>,
): AsyncGenerator<[bigint, Entry]> {
  const { layout, contextHash, caps, tracker, pages } = context;
  const start = layout.partitionStart,
    end = layout.partitionEndExclusive;
  const width = pageCapacity(caps.maxPhysicalPageBytes);
  const directory = new FindingDirectory(pages, (end - start + width - 1n) / width, head.root);
  const shape = (i: bigint) => pageShape(start, end, width, i);
  let retrieved = 0n,
    verified = 0n,
    disputed = 0n,
    readyCount = 0n,
    next = start;
  function check() {
    if (read.abortSignal?.aborted) throw new HistoryError("ABORTED", "Paged recovery cancelled");
  }
  check();
  if (head.contextHash !== contextHash) stale("Mismatched finding context");
  for await (const saved of directory.walk(
    (digest) => {
      check();
      return keep?.(digest);
    },
    (i) => shape(i).size,
  )) {
    const extent = shape(saved.index);
    const page = new FindingPage(extent, contextHash, saved);
    const before = retrieved;
    for (let p = extent.first; p < extent.stop; p++) {
      const entry = page.read(tracker, p);
      if (!entry) continue;
      if (directoryBinding(tracker.expected)) await bindEntry(tracker, p, entry);
      retrieved++;
      if (retrieved > head.retrievedRecords) stale("Too many paged findings");
      if (entry.verified) verified++;
      if (entry.disputed) disputed++;
      if (ready(entry)) {
        readyCount++;
        if (p === next) next++;
      }
      yield [p, entry];
    }
    if (retrieved === before) stale("Empty committed finding page");
  }
  check();
  if (
    next !== head.nextPosition ||
    retrieved !== head.retrievedRecords ||
    readyCount !== head.readyRecords ||
    verified !== head.verifiedRecords ||
    disputed !== head.disputedRecords
  )
    stale("Paged findings differ from the checkpoint");
}
