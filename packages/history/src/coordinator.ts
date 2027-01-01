import { pagedWorkerBytes } from "./checkpointDirectory.js";
import { findingLimits } from "./findingCache.js";
import { openPagedSession, type PagedRecoverySession, type PagedRecoverySummary } from "./pagedCheckpoint.js";
import type { PagedCoordinatorOptions, PartitionOptions } from "./partitionHeads.js";
import { PackedBitmap } from "./bitmap.js";
import { stale } from "./checkpoint.js";
import { createCoverage } from "./coverage.js";
import { createCoverageCursor } from "./cursor.js";
import { HistoryError } from "./errors.js";
import { isDigest } from "./frontier.js";
import { PartitionProgress, type GlobalCoverage } from "./globalCoverage.js";
import { assertWithinLimit } from "./limits.js";
import { coverageView, type ResolvedCoverage } from "./manifest.js";
import { checkRead, collectHeads, matches, readHead, type CoordinatorOptions, type PartitionSnapshot } from "./partitionHeads.js";
import { CoveragePartitions } from "./partitions.js";
import { storeError } from "./persistence.js";
import {
  createRecoverySession,
  resumeRecovery,
  type RecoveryBatch,
  type RecoveryOptions,
  type RecoverySession,
  type RecoverySummary,
} from "./recoverySession.js";
import type { HistoricalReadOptions } from "./rpc.js";

type BatchSource = Parameters<RecoverySession["processBatch"]>[0];
type Summary = RecoverySummary | PagedRecoverySummary;
export interface PartitionResult<S extends Summary = RecoverySummary> extends RecoveryBatch {
  /** Empty logical partitions need neither a session nor a checkpoint. */
  readonly summary: S | null;
}

export interface ReconstructionProgress extends PartitionSnapshot {
  readonly coverage: GlobalCoverage;
}

export interface ReconstructionCoordinator<S extends Summary = RecoverySummary> {
  processPartition(partitionId: number, source: BatchSource, options?: HistoricalReadOptions): Promise<PartitionResult<S>>;
  getGlobalCoverage(): GlobalCoverage;
  listIncompletePartitions(): readonly number[];
  commitReconstructionProgress(options?: HistoricalReadOptions): Promise<ReconstructionProgress>;
  close(): void;
}

type Approval = string | ((snapshot: PartitionSnapshot) => boolean);

async function open(
  expected: ResolvedCoverage,
  input: PartitionOptions,
  approval?: Approval,
  read: HistoricalReadOptions = {},
): Promise<ReconstructionCoordinator<Summary>> {
  checkRead(read);
  const { view, limits } = coverageView(expected);
  const { partitionCount, evidenceRef, store, batchSize, extensions, trustedReaders, providerSet } = input;
  const layout = new CoveragePartitions(view, partitionCount);
  if (view.status !== "known") throw new HistoryError("MISSING_EVIDENCE", "Reconstruction needs a known total");
  if (typeof store?.load !== "function" || typeof store.commit !== "function") storeError("Expected a partition checkpoint store");
  const trust = {
    ...(trustedReaders === undefined ? {} : { trustedReaders: new Map(trustedReaders) }),
    ...(providerSet === undefined ? {} : { providerSet }),
    ...(input.policy === undefined ? {} : { policy: input.policy }),
  };
  const tracker = createCoverage(view, trust);
  const paged = input.paged && { store: input.paged.store, limits: findingLimits(limits, input.paged.limits) };
  const options: PartitionOptions = {
    ...(paged ? { paged } : {}),
    ...trust,
    policy: tracker.policy,
    store,
    partitionCount,
    evidenceRef,
    ...(batchSize === undefined ? {} : { batchSize }),
    ...(extensions === undefined ? {} : { extensions: Object.freeze({ ...extensions }) }),
  };
  const context = await createCoverageCursor(tracker, { ...options, partitionId: 0 });
  const progress = new PartitionProgress(view.manifestRef, view.expectedRecords, partitionCount);
  // P1 publication compares two prior slots with one proposed checkpoint.
  // The verification batch and publication buffers are used in separate phases.
  const checkpointBytes = 3n * BigInt(limits.maxCheckpointBytes);
  const workerBytes = paged
    ? BigInt(pagedWorkerBytes(limits, paged.limits))
    : checkpointBytes > limits.maxBatchBytes
      ? checkpointBytes
      : BigInt(limits.maxBatchBytes);
  if (progress.nonempty) assertWithinLimit("maxInFlightBytes", workerBytes, limits);
  const worker = coverageView(view, true).view;
  const active = new PackedBitmap(progress.nonempty);
  const uncertain = new Set<number>();
  let committing = false,
    closed = false;
  checkRead(read);
  if (approval !== undefined) {
    const snapshot = await collectHeads(progress.nonempty, context, read, (id) => readHead(tracker, options, id));
    if (typeof approval === "string") {
      if (approval !== snapshot.digest) stale("Reconstruction progress differs from the pinned heads");
    } else if (approval(snapshot) !== true) throw new HistoryError("MISSING_EVIDENCE", "Partition heads were not authenticated");
    // A second pass after authentication also catches a new publication on
    // an ID that was absent in the first pass. Never install saved counters.
    let next = 0;
    for (let id = 0; id < progress.nonempty; id++) {
      checkRead(read);
      const ref = snapshot.heads[next];
      if (ref?.partitionId !== id) {
        if (await readHead(tracker, options, id)) stale("Partition appeared during recovery");
        continue;
      }
      next++;
      const session = paged
        ? await openPagedSession(worker, { ...options, paged, partitionId: id }, ref.digest, false, read)
        : await resumeRecovery(worker, { ...options, partitionId: id }, (head) => matches(head, ref));
      try {
        progress.replace(session.getRecoverySummary());
      } finally {
        session.close();
      }
    }
    checkRead(read);
  }

  function ensureOpen() {
    if (closed) stale("Reconstruction coordinator is closed");
  }
  function idle() {
    ensureOpen();
    if (committing || active.count()) stale("Reconstruction coordinator is busy");
  }
  function invalidate(id: number) {
    uncertain.add(id);
    progress.forget(id);
  }

  async function processPartition(id: number, source: BatchSource, cancellation: HistoricalReadOptions = {}): Promise<PartitionResult<Summary>> {
    ensureOpen();
    checkRead(cancellation);
    if (committing) stale("Reconstruction progress is being checked");
    const part = layout.partition(id);
    if (!part.expectedRecords) {
      if (typeof source !== "function" && (!Array.isArray(source) || source.length))
        throw new HistoryError("CONFLICTING_EVIDENCE", "Empty partition cannot accept records");
      return Object.freeze({ byteLength: 0, results: Object.freeze([]), summary: null });
    }
    if (uncertain.has(id) || active.has(id)) stale("Partition is busy or requires authenticated recovery");
    const workers = active.count() + 1;
    assertWithinLimit("maxActivePartitions", workers, limits);
    assertWithinLimit("maxConcurrency", workers, limits);
    assertWithinLimit("maxInFlightBytes", BigInt(workers) * workerBytes, limits);
    // Reserve before the first await. Each worker owns at most one session.
    active.add(id);
    let session: RecoverySession | PagedRecoverySession | undefined;
    try {
      const ref = progress.head(id);
      let submitted = false;
      const local: RecoveryOptions = {
        ...options,
        partitionId: id,
        store: {
          load: (partition, cap) => store.load(partition, cap),
          commit(change) {
            submitted = true;
            return store.commit(change);
          },
        },
      };
      try {
        session = paged
          ? await openPagedSession(worker, { ...local, paged }, ref?.digest, true, cancellation)
          : ref
            ? await resumeRecovery(worker, local, (head) => matches(head, ref))
            : await createRecoverySession(worker, local);
      } catch (error) {
        if (ref) invalidate(id);
        throw error;
      }
      const batch = await session.processBatch(source, cancellation).catch((error) => {
        if (paged && ref && error instanceof HistoryError && error.code === "STALE_CHECKPOINT") invalidate(id);
        throw error;
      });
      if (session.getRecoverySummary().dirty) {
        try {
          await session.commitProgress(cancellation);
        } catch (error) {
          // A failed acknowledgement can mean the write actually committed.
          // Do not report an earlier complete head after a possible dispute.
          if (submitted || ref || (error instanceof HistoryError && error.code === "STALE_CHECKPOINT")) invalidate(id);
          throw error;
        }
      }
      const summary = session.getRecoverySummary();
      progress.replace(summary);
      return Object.freeze({ ...batch, summary });
    } finally {
      session?.close();
      active.remove(id);
    }
  }

  async function commitReconstructionProgress(cancellation: HistoricalReadOptions = {}): Promise<ReconstructionProgress> {
    idle();
    if (uncertain.size) stale("Reopen the coordinator with authenticated partition heads");
    committing = true;
    try {
      const snapshot = await collectHeads(progress.nonempty, context, cancellation, async (id) => {
        try {
          const head = await readHead(tracker, options, id);
          if (!matches(head, progress.head(id))) stale("Partition head changed during reconstruction");
          return head;
        } catch (error) {
          if (progress.head(id)) invalidate(id);
          throw error;
        }
      });
      return Object.freeze({ ...snapshot, coverage: progress.summary(0) });
    } finally {
      committing = false;
    }
  }

  return Object.freeze({
    processPartition,
    commitReconstructionProgress,
    getGlobalCoverage() {
      ensureOpen();
      return progress.summary(active.count());
    },
    listIncompletePartitions() {
      ensureOpen();
      return progress.incomplete();
    },
    close() {
      if (!closed) {
        idle();
        closed = true;
      }
    },
  });
}

export function createReconstructionCoordinator(
  expected: ResolvedCoverage,
  options: PagedCoordinatorOptions,
): Promise<ReconstructionCoordinator<PagedRecoverySummary>>;
export function createReconstructionCoordinator(expected: ResolvedCoverage, options: CoordinatorOptions): Promise<ReconstructionCoordinator>;
export function createReconstructionCoordinator(expected: ResolvedCoverage, options: PartitionOptions) {
  return open(expected, options);
}

/** Authenticate the whole ordered vector, including any missing IDs. An
 * application may check independent per-partition pins after a partial run. */
export function resumeReconstruction(
  expected: ResolvedCoverage,
  options: PagedCoordinatorOptions,
  approval: Approval,
  read?: HistoricalReadOptions,
): Promise<ReconstructionCoordinator<PagedRecoverySummary>>;
export function resumeReconstruction(
  expected: ResolvedCoverage,
  options: CoordinatorOptions,
  approval: Approval,
  read?: HistoricalReadOptions,
): Promise<ReconstructionCoordinator>;
export async function resumeReconstruction(expected: ResolvedCoverage, options: PartitionOptions, approval: Approval, read: HistoricalReadOptions = {}) {
  if (typeof approval !== "function" && !isDigest(approval))
    throw new HistoryError("MISSING_EVIDENCE", "Expected a trusted reconstruction digest or authenticator");
  return open(expected, options, approval, read);
}
