import { bitmapCapacity } from "./bitmap.js";
import { stale } from "./checkpoint.js";
import { applyVerificationResult, createCoverage, getCoverageStatus, type Coverage, type CoverageOptions, type CoverageStatus } from "./coverage.js";
import { receiptOf } from "./coverageBinding.js";
import type { CoverageCheckpoint } from "./coverageCheckpoint.js";
import { ready, retrievedEntry, stateOf, states, type Entry } from "./coverageState.js";
import { createCoverageCursor, nextBatch, type CoverageCursor, type CoverageCursorOptions } from "./cursor.js";
import { hashFields, hex } from "./digest.js";
import { HistoryError } from "./errors.js";
import { encodeRecordIdentity } from "./identity.js";
import type { PositionInterval } from "./intervals.js";
import { assertWithinLimit } from "./limits.js";
import { checkPositionClaim, directoryBinding, type RecordPosition, type ResolvedCoverage } from "./manifest.js";
import { CoveragePersistence, type CoverageStore } from "./persistence.js";
import { scanHistoricalStream, unpack, type HistoricalStreamInput, type StreamVerification } from "./stream.js";
import { abortableRead, type ChunkReadOptions } from "./streaming.js";

export interface RecoveryOptions extends CoverageCursorOptions, CoverageOptions {
  readonly store: CoverageStore;
}
export type Cancellation = Pick<ChunkReadOptions, "abortSignal">;
export type RecoveryReader = (claim: RecordPosition, options: Cancellation) => HistoricalStreamInput | null | Promise<HistoricalStreamInput | null>;

export interface RecoverySummary {
  readonly manifestRef: string;
  readonly partitionId: number;
  readonly partitionStart: bigint;
  readonly partitionEndExclusive: bigint;
  readonly nextPosition: bigint;
  readonly expectedRecords: bigint;
  readonly retrievedRecords: bigint;
  readonly missingRecords: bigint;
  readonly disputedRecords: bigint;
  readonly readyRecords: bigint;
  readonly remainingRecords: bigint;
  readonly complete: boolean;
  readonly dirty: boolean;
  readonly checkpoint: CoverageCheckpoint | null;
}

export interface RecoveryResult extends StreamVerification {
  readonly position: RecordPosition;
  readonly operationId: string;
  /** Reapplying this frame added no new findings. */
  readonly duplicate: boolean;
  /** Final coverage after all items in this batch, including late disputes. */
  readonly status: CoverageStatus;
}
export interface RecoveryBatch {
  readonly byteLength: number;
  readonly results: readonly RecoveryResult[];
}

export interface RecoverySession {
  listMissingRanges(): IterableIterator<PositionInterval>;
  processBatch(source: readonly HistoricalStreamInput[] | RecoveryReader, options?: Cancellation): Promise<RecoveryBatch>;
  commitProgress(options?: Cancellation): Promise<CoverageCheckpoint>;
  getRecoverySummary(): RecoverySummary;
  close(): void;
}

interface Context {
  tracker: Coverage;
  persistence: CoveragePersistence;
  layout: CoverageCursor;
  next: bigint;
  head: CoverageCheckpoint | null;
  dirty: boolean;
}

export function check(signal: Cancellation["abortSignal"]) {
  if (signal?.aborted) throw new HistoryError("ABORTED", "Recovery cancelled");
}

function* gaps(start: bigint, end: bigint, resolved: bigint[]) {
  for (const p of resolved.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (start < p) yield Object.freeze({ start, endExclusive: p });
    start = p + 1n;
  }
  if (start < end) yield Object.freeze({ start, endExclusive: end });
}

async function* retrieve({ tracker, layout, next }: Context, read: RecoveryReader, options: Cancellation) {
  if (next === layout.partitionEndExclusive) return;
  const width = BigInt(bitmapCapacity);
  const start = next - ((next - layout.partitionStart) % width);
  const batch = nextBatch(stateOf(tracker).entries, start, layout.partitionEndExclusive, next, layout.batchSize);
  yield* readPending(layout, batch.pendingPositions, read, options);
}

export async function* readPending(layout: CoverageCursor, positions: Iterable<bigint>, read: RecoveryReader, options: Cancellation) {
  for (const position of positions) {
    const claim = Object.freeze({ manifestRef: layout.manifestRef, position });
    const input = await abortableRead(() => read(claim, options), options.abortSignal);
    check(options.abortSignal);
    if (input === null) continue;
    const entry = unpack(input);
    if (entry.position !== undefined) checkPositionClaim(claim, entry.position);
    yield { record: entry.record, position: claim, ...(entry.observations === undefined ? {} : { observations: entry.observations }) };
  }
}

export function explicit(items: readonly HistoricalStreamInput[], size: number) {
  if (!Array.isArray(items)) throw new HistoryError("INVALID_RECORD", "Expected a recovery batch or position reader");
  const count = items.length;
  if (!Number.isSafeInteger(count) || count < 0) throw new HistoryError("INVALID_RECORD", "Invalid recovery batch length");
  if (count > size) throw new HistoryError("LIMIT_EXCEEDED", "Recovery batch exceeds cursor size", { field: "maxBatchRecords", actual: count, allowed: size });
  const batch: HistoricalStreamInput[] = [];
  for (let i = 0; i < count; i++) {
    const entry = Object.getOwnPropertyDescriptor(items, i);
    if (!entry || !("value" in entry)) throw new HistoryError("INVALID_RECORD", "Expected a dense recovery batch");
    batch.push(entry.value);
  }
  return batch;
}

// Only touched entries are copied. The private staging view shares the original
// receipt binding, so the normal coverage transition rules apply on every retry.
export async function stageBatch(
  context: Pick<Context, "tracker" | "layout" | "next">,
  items: readonly StreamVerification[],
  signal: Cancellation["abortSignal"],
  read?: (p: bigint) => Promise<Entry | undefined>,
) {
  const { tracker, layout } = context;
  const state = stateOf(tracker);
  const draft = Object.freeze({ ...tracker });
  const entries = new Map<bigint, Entry>();
  const staged = { ...state, entries };
  states.set(draft, staged);
  const outcomes = [];
  let added = 0;
  let next = context.next;
  for (const item of items) {
    check(signal);
    const claim = item.position;
    const receipt = receiptOf(item.result);
    if (!claim || !receipt || receipt.coverage !== tracker.expected || receipt.position !== claim.position)
      throw new HistoryError("MISSING_EVIDENCE", "Missing indexed verification receipt");
    const p = claim.position;
    if (p < layout.partitionStart || p >= layout.partitionEndExclusive) throw new HistoryError("CONFLICTING_EVIDENCE", "Record outside recovery partition");
    const operationId = await hashFields([
      "THCV/recover/verify/1",
      layout.manifestDigest,
      layout.partitionCount,
      layout.partitionId,
      tracker.policy,
      hex(encodeRecordIdentity(item.identity, state.limits)),
    ]);
    const prior = entries.get(p) ?? (read ? await read(p) : state.entries.get(p));
    const before = prior?.revision;
    if (!prior) {
      added++;
      if (!read) assertWithinLimit("maxIntervals", state.entries.size + added, state.limits);
    }
    if (!entries.has(p)) entries.set(p, prior ? { ...prior } : retrievedEntry(receipt.digest));
    const directory = directoryBinding(tracker.expected);
    const stagedEntry = entries.get(p)!;
    if (directory && !stagedEntry.location) stagedEntry.location = await directory.locate(p);
    const status = applyVerificationResult(draft, claim, item.result);
    const current = entries.get(p)!;
    if (status.dependency === "blocked" && p < next) next = p;
    const duplicate = before === current.revision && receipt.digest === current.digest;
    outcomes.push({ ...item, position: claim, operationId, duplicate });
  }
  const results = Object.freeze(outcomes.map((item) => Object.freeze({ ...item, status: getCoverageStatus(draft, item.position) })));
  check(signal);
  return { entries, results, added, counters: staged, next };
}

async function applyBatch(context: Context, items: readonly StreamVerification[], signal: Cancellation["abortSignal"]) {
  const { tracker, layout } = context;
  const state = stateOf(tracker);
  const batch = await stageBatch(context, items, signal);
  const { entries, results, counters: staged } = batch;
  let next = batch.next;
  check(signal);
  // No awaits or external callbacks between validation and publication.
  for (const [p, entry] of entries) {
    if (state.entries.get(p)?.revision === entry.revision) continue;
    state.entries.set(p, entry);
    context.dirty = true;
  }
  state.ready = staged.ready;
  state.verified = staged.verified;
  state.disputed = staged.disputed;
  while (next < layout.partitionEndExclusive) {
    const entry = state.entries.get(next);
    if (!entry || !ready(entry)) break;
    next++;
  }
  context.next = next;
  return results;
}

class Session implements RecoverySession {
  #context: Context | undefined;
  #busy = false;
  constructor(context: Context) {
    this.#context = context;
  }

  #open() {
    return this.#context ?? stale("Recovery session is closed");
  }
  async #exclusive<T>(work: (context: Context) => Promise<T>) {
    if (this.#busy) stale("Recovery session is busy");
    this.#busy = true;
    try {
      return await work(this.#open());
    } finally {
      this.#busy = false;
    }
  }
  close() {
    if (this.#busy) stale("Recovery session is busy");
    this.#context = undefined;
  }
  listMissingRanges() {
    const { tracker, layout, next } = this.#open();
    const resolved: bigint[] = [];
    for (const [p, entry] of stateOf(tracker).entries) if (p >= next && ready(entry)) resolved.push(p);
    return gaps(next, layout.partitionEndExclusive, resolved);
  }
  getRecoverySummary(): RecoverySummary {
    const { tracker, layout, next, dirty, head } = this.#open();
    const { manifestRef, partitionId, partitionStart, partitionEndExclusive } = layout;
    const state = stateOf(tracker);
    const expectedRecords = partitionEndExclusive - partitionStart;
    const retrievedRecords = BigInt(state.entries.size);
    return Object.freeze({
      manifestRef,
      partitionId,
      partitionStart,
      partitionEndExclusive,
      nextPosition: next,
      expectedRecords,
      retrievedRecords,
      missingRecords: expectedRecords - retrievedRecords,
      disputedRecords: state.disputed,
      readyRecords: state.ready,
      remainingRecords: expectedRecords - state.ready,
      complete: next === partitionEndExclusive,
      dirty,
      checkpoint: head,
    });
  }
  processBatch(source: readonly HistoricalStreamInput[] | RecoveryReader, { abortSignal }: Cancellation = {}) {
    return this.#exclusive(async (context) => {
      check(abortSignal);
      const { tracker, layout } = context;
      const options = Object.freeze(abortSignal ? { abortSignal } : {});
      const input = typeof source === "function" ? retrieve(context, source, options) : explicit(source, layout.batchSize);
      const stream = scanHistoricalStream(
        input,
        tracker.policy,
        { ...options, coverage: tracker.expected, limits: stateOf(tracker).limits },
        { recoveryBatch: typeof source === "function" ? "read" : "explicit" },
      );
      for await (const batch of stream) {
        const results = await applyBatch(context, batch.results, abortSignal);
        return Object.freeze({ byteLength: batch.byteLength, results });
      }
      check(abortSignal);
      return Object.freeze({ byteLength: 0, results: Object.freeze([]) });
    });
  }
  commitProgress({ abortSignal }: Cancellation = {}) {
    return this.#exclusive(async (context) => {
      check(abortSignal);
      const change = await context.persistence.begin(context.head);
      if (abortSignal?.aborted) {
        change.abort();
        check(abortSignal);
      }
      const head = await change.commit(abortSignal ? { abortSignal } : {});
      context.head = head;
      context.dirty = false;
      return head;
    });
  }
}

async function open(expected: ResolvedCoverage, options: RecoveryOptions, accept?: (head: CoverageCheckpoint) => boolean) {
  const tracker = createCoverage(expected, options);
  const { partitionCount, partitionId, evidenceRef, batchSize, extensions, store } = options;
  const cursor = {
    partitionCount,
    partitionId,
    evidenceRef,
    ...(batchSize === undefined ? {} : { batchSize }),
    ...(extensions === undefined ? {} : { extensions: Object.freeze({ ...extensions }) }),
  };
  const persistence = new CoveragePersistence(tracker, cursor, store);
  const head = accept ? await persistence.recover(accept) : null;
  if (accept && !head) stale("No recovery checkpoint to resume");
  if (!accept && (await persistence.load())) stale("Existing checkpoint requires authenticated recovery");
  const layout = head?.cursor ?? (await createCoverageCursor(tracker, cursor));
  return Object.freeze(new Session({ tracker, persistence, layout, next: layout.nextPosition, head, dirty: false }));
}

export function createRecoverySession(expected: ResolvedCoverage, options: RecoveryOptions): Promise<RecoverySession> {
  return open(expected, options);
}
export async function resumeRecovery(
  expected: ResolvedCoverage,
  options: RecoveryOptions,
  accept: (head: CoverageCheckpoint) => boolean,
): Promise<RecoverySession> {
  if (typeof accept !== "function") throw new HistoryError("MISSING_EVIDENCE", "Recovery requires checkpoint authentication");
  return open(expected, options, accept);
}
