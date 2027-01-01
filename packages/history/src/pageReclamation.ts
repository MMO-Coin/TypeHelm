import { stale } from "./checkpoint.js";
import { checkpointEntries, pageContext, type PagedRecoveryOptions } from "./checkpointDirectory.js";
import { createCoverage } from "./coverage.js";
import { stateOf } from "./coverageState.js";
import { findingLimits } from "./findingCache.js";
import { HistoryError } from "./errors.js";
import type { FindingStore } from "./findingStore.js";
import type { ResolvedCoverage } from "./manifest.js";
import { pageHeads, type PagedCheckpoint } from "./pageCommit.js";
import { storeError, type CoverageStore } from "./persistence.js";
import type { HistoricalReadOptions } from "./rpc.js";

/** One dedicated layout namespace. Exclude writers for the full mark and
 * sweep, invalidate older staging epochs and start with an empty mark set.
 * Sweep only after mark returns successfully. */
export interface ReclaimableStore extends FindingStore, CoverageStore {
  maintenanceEpoch(): string;
  collect(mark: (keep: (digest: string) => void | Promise<void>) => Promise<void>, partitionCount: number): Promise<number>;
}

/** Offline only. Require a trusted pin or explicit approval of absence for
 * every partition. The immediate predecessor is bound by the latest digest. */
export async function reclaimPagedCheckpoints(
  expected: ResolvedCoverage,
  options: Omit<PagedRecoveryOptions, "partitionId">,
  approve: (partitionId: number, head: PagedCheckpoint | null) => boolean,
  read: HistoricalReadOptions = {},
) {
  const store = options.store as ReclaimableStore;
  if (store !== options.paged?.store || typeof store.collect !== "function" || typeof store.maintenanceEpoch !== "function")
    storeError("Reclamation requires a single exclusively owned paged store");
  if (typeof approve !== "function") throw new HistoryError("MISSING_EVIDENCE", "Missing checkpoint authorizer");
  const tracker = createCoverage(expected, options);
  const { partitionCount, evidenceRef, batchSize, extensions } = options;
  const fixed = {
    partitionCount,
    evidenceRef,
    store,
    paged: { store, limits: findingLimits(stateOf(tracker).limits, options.paged.limits) },
    ...(batchSize === undefined ? {} : { batchSize }),
    ...(extensions ? { extensions: Object.freeze({ ...extensions }) } : {}),
  };
  const first = await pageContext(tracker, { ...fixed, partitionId: 0 });
  function check() {
    if (read.abortSignal?.aborted) throw new HistoryError("ABORTED", "Page reclamation cancelled");
  }
  check();
  return store.collect(async (keep) => {
    for (let partitionId = 0; partitionId < partitionCount; partitionId++) {
      check();
      const context = partitionId === 0 ? first : await pageContext(tracker, { ...fixed, partitionId });
      const { head, valid, damaged } = await pageHeads(context);
      if (damaged || (head && head.generation > 1n && valid.length !== 2)) stale("Cannot reclaim with damaged or missing checkpoint lineage");
      if (approve(partitionId, head) !== true) throw new HistoryError("MISSING_EVIDENCE", "Untrusted partition during reclamation");
      for (const saved of valid)
        for await (const _ of checkpointEntries(context, saved, read, keep)) {
          /* verify before sweeping */
        }
    }
    check();
  }, partitionCount);
}
