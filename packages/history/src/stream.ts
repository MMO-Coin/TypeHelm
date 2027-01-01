import { boundInput, boundEvidence } from "./coverageBinding.js";
import { HistoryError } from "./errors.js";
import { checkObservationLimit } from "./evidence.js";
import { compareRecordIdentity, equalTransactionId } from "./identity.js";
import { assertWithinLimit, defaultVerificationLimits, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import {
  checkPositionClaim,
  deriveRecordPosition,
  lookupPosition,
  pageBinding,
  snapshotClaim,
  type RecordPosition,
  type ResolvedCoverage,
} from "./manifest.js";
import { validateVerificationPolicy } from "./policy.js";
import type { HistoricalProviderSet } from "./providers.js";
import type { HistoricalReadOptions, HistoricalRpcReader, HistoricalSlot } from "./rpc.js";
import type { CanonicalRecordId, HistoricalRecord, VerificationPolicy, VerificationResult } from "./types.js";
import { checkCoverageScope, prepareVerification } from "./verify.js";

type RecordInput = HistoricalRecord | Uint8Array;
interface Entry {
  readonly record: RecordInput;
  readonly observations?: readonly HistoricalSlot[];
  readonly position?: RecordPosition;
}

/** A record or one complete THRC frame, optionally accompanied by per-record evidence. */
export type HistoricalStreamInput = RecordInput | Entry;

export interface HistoricalStreamOptions extends HistoricalReadOptions {
  readonly limits?: Partial<VerificationLimits>;
  /** Independent of how many records fit in a batch. */
  readonly maxObservationsPerRecord?: number;
  readonly trustedReaders?: ReadonlyMap<HistoricalRpcReader, string>;
  readonly providerSet?: HistoricalProviderSet;
  /** When supplied, every record must have an exact position in this snapshot. */
  readonly coverage?: ResolvedCoverage;
}

export interface StreamVerification {
  readonly identity: CanonicalRecordId;
  readonly position?: RecordPosition;
  readonly result: VerificationResult;
}

export interface VerificationBatch {
  readonly batchIndex: bigint;
  /** Input ordinals in this scan, never manifest positions. */
  readonly startIndex: bigint;
  readonly endIndexExclusive: bigint;
  readonly byteLength: number;
  readonly results: readonly StreamVerification[];
}

export type HistoricalStreamSource = AsyncIterable<HistoricalStreamInput> | Iterable<HistoricalStreamInput>;
interface Work {
  identity: CanonicalRecordId;
  position?: RecordPosition;
  byteLength: number;
  verify: () => Promise<VerificationResult>;
}

export function checkOrder(prior: CanonicalRecordId, id: CanonicalRecordId, limits: VerificationLimits) {
  const sameSlot = prior.slot === id.slot;
  if (
    compareRecordIdentity(prior, id, limits) >= 0 ||
    (sameSlot && prior.blockHash !== id.blockHash) ||
    (sameSlot && prior.transactionIndex === id.transactionIndex && !equalTransactionId(prior.transactionId, id.transactionId, limits))
  )
    throw new HistoryError("CONFLICTING_EVIDENCE", "Expected unique records in canonical order on one fork", { slot: id.slot });
}

export function unpack(item: HistoricalStreamInput): Entry {
  if (!item || typeof item !== "object") throw new HistoryError("INVALID_RECORD", "Expected a historical record or frame");
  if (!("record" in item)) return { record: item };
  // Consume only own data properties. A producer cannot inject accessors,
  // a policy, reader trust or resource overrides into a work item.
  for (const field of ["record", "position", "observations"]) {
    if (!(field in item)) continue;
    const property = Object.getOwnPropertyDescriptor(item, field);
    if (!property || !("value" in property)) throw new HistoryError("INVALID_RECORD", "Expected a stream data property", { field });
  }
  return item;
}

function prepare(
  item: HistoricalStreamInput,
  prior: CanonicalRecordId | undefined,
  policy: VerificationPolicy,
  limits: VerificationLimits & { maxObservationsPerRecord: number },
  trustedReaders: ReadonlyMap<HistoricalRpcReader, string>,
  providerSet?: HistoricalProviderSet,
  coverage?: ResolvedCoverage,
): Work | Promise<Work> {
  const entry = unpack(item);
  const { record, byteLength, binding } = boundInput(entry.record, limits, coverage);
  const identity = record.identity;
  if (prior) checkOrder(prior, identity, limits);
  const paged = coverage && pageBinding(coverage);
  const inline = coverage && !paged ? deriveRecordPosition(coverage, identity) : undefined;
  if (entry.position !== undefined && !coverage) throw new HistoryError("MISSING_EVIDENCE", "A position claim requires trusted coverage");
  if (inline && entry.position !== undefined) checkPositionClaim(inline, entry.position);
  // Consume mutable RPC evidence and position claims before starting any page read.
  const supplied = paged && entry.position !== undefined ? snapshotClaim(entry.position) : undefined;
  const verify = prepareVerification(
    record,
    policy,
    {
      ...(providerSet ? { providerSet } : { trustedReaders }),
      ...(entry.observations === undefined ? {} : { observations: entry.observations }),
    },
    limits,
    !!coverage,
    binding,
    limits.maxObservationsPerRecord,
  );
  if (paged) return Promise.resolve(lookupPosition(coverage, identity)).then(finish);
  return finish(inline);

  function finish(position?: RecordPosition): Work {
    if (supplied && position) checkPositionClaim(position, supplied);
    return { identity, byteLength, verify: () => verify(position), ...(position ? { position } : {}) };
  }
}

/** One sorted partition per stream. No worker reads the source or publishes partial batches. */
export function verifyHistoricalStream(
  source: HistoricalStreamSource,
  requirements: VerificationPolicy,
  options: HistoricalStreamOptions = {},
): AsyncIterableIterator<VerificationBatch> {
  return scanHistoricalStream(source, requirements, options);
}

/** A previously committed short final batch stays sealed if the source grows.
 * Chunk readers reserve their own buffers before the verifier assigns workers. */
export function scanHistoricalStream(
  source: HistoricalStreamSource,
  requirements: VerificationPolicy,
  options: HistoricalStreamOptions,
  {
    replayBoundary,
    reservedBytes = 0,
    recoveryBatch,
  }: {
    replayBoundary?: bigint;
    reservedBytes?: number;
    /** Only the coordinator may replay indexed positions in arbitrary order. */
    recoveryBatch?: "explicit" | "read";
  } = {},
): AsyncIterableIterator<VerificationBatch> {
  const policy = validateVerificationPolicy(requirements);
  const { coverage, abortSignal, maxObservationsPerRecord = defaultVerificationLimits.maxBatchRecords } = options;
  checkObservationLimit(maxObservationsPerRecord);
  const limits = { ...resolveVerificationLimits(options.limits), maxObservationsPerRecord };
  if (coverage) checkCoverageScope(policy.scope, coverage);
  const trust = boundEvidence(coverage, policy, options);
  const trustedReaders = new Map(trust.trustedReaders);
  const providerSet = trust.providerSet;
  if (providerSet && trustedReaders.size) throw new HistoryError("INVALID_POLICY", "Choose one provider trust configuration");

  function checkAbort() {
    if (abortSignal?.aborted) throw new HistoryError("ABORTED", "Historical verification cancelled");
  }

  async function* scan(): AsyncGenerator<VerificationBatch> {
    let prior: CanonicalRecordId | undefined;
    let batchIndex = 0n,
      startIndex = 0n;
    let batchBytes = 0,
      activeBytes = 0;
    const pending: Work[] = [];
    let results: StreamVerification[] = [];

    async function drain() {
      checkAbort();
      // Wait for the entire bounded group, including on failure. Settlement
      // order cannot change output order or which error is reported first.
      const settled = await Promise.allSettled(pending.map((work) => work.verify()));
      checkAbort();
      for (const [i, outcome] of settled.entries()) {
        if (outcome.status === "rejected") throw outcome.reason;
        const { identity, position } = pending[i]!;
        results.push(Object.freeze({ identity, ...(position ? { position } : {}), result: outcome.value }));
      }
      pending.length = 0;
      activeBytes = 0;
    }

    async function flush(): Promise<VerificationBatch> {
      if (pending.length) await drain();
      checkAbort();
      const endIndexExclusive = startIndex + BigInt(results.length);
      const batch = Object.freeze({ batchIndex, startIndex, endIndexExclusive, byteLength: batchBytes, results: Object.freeze(results) });
      startIndex = endIndexExclusive;
      batchIndex++;
      batchBytes = 0;
      results = [];
      return batch;
    }

    checkAbort();
    for await (const item of source) {
      checkAbort();
      const prepared = prepare(item, prior, policy, limits, trustedReaders, providerSet, coverage);
      const work = prepared instanceof Promise ? await prepared : prepared;
      if (!recoveryBatch) prior = work.identity;
      assertWithinLimit("maxInFlightBytes", reservedBytes + activeBytes + work.byteLength, limits);
      if (work.byteLength > limits.maxBatchBytes - batchBytes) {
        // A position reader can fetch this boundary record again. Explicit
        // batches must either fit in full or leave the session unchanged.
        if (recoveryBatch === "read") break;
        if (recoveryBatch === "explicit") assertWithinLimit("maxBatchBytes", batchBytes + work.byteLength, limits);
        yield await flush();
        checkAbort();
      }
      pending.push(work);
      activeBytes += work.byteLength;
      batchBytes += work.byteLength;
      const count = results.length + pending.length;
      if (recoveryBatch) assertWithinLimit("maxBatchRecords", count, limits);
      if (recoveryBatch === "read" && batchBytes === limits.maxBatchBytes) break;
      if (
        !recoveryBatch &&
        (count === limits.maxBatchRecords ||
          batchBytes === limits.maxBatchBytes ||
          (replayBoundary !== undefined && startIndex + BigInt(count) === replayBoundary))
      ) {
        yield await flush();
        checkAbort();
      } else if (pending.length === limits.maxConcurrency || activeBytes > limits.maxInFlightBytes - reservedBytes - limits.maxRecordBytes) {
        // Reserve a worst-case frame before asking the producer for another.
        // Completing work early does not move a deterministic batch boundary.
        await drain();
      }
    }
    checkAbort();
    if (batchBytes) yield await flush();
  }

  return scan();
}
