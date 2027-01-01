import { bitmapCapacity } from "./bitmap.js";
import { label, stale } from "./checkpoint.js";
import type { Coverage } from "./coverage.js";
import { boundEvidence } from "./coverageBinding.js";
import { ready, stateOf, type Entry } from "./coverageState.js";
import { hashFields, hashList, manifestDigest } from "./digest.js";
import { HistoryError } from "./errors.js";
import { assertWithinLimit } from "./limits.js";
import { CoveragePartitions } from "./partitions.js";
import { providerContext } from "./providers.js";
import { readerSource } from "./rpc.js";
import type { HistoricalScope } from "./types.js";

export interface CursorExtensions {
  readonly schemaVersion: 1;
  readonly merkleFrontierRef?: string;
  readonly archiveFrameRef?: string;
}

export interface CoverageCursorOptions {
  readonly partitionCount: number;
  readonly partitionId: number;
  /** Stable host reference for the evidence snapshot, including its provenance. */
  readonly evidenceRef: string;
  readonly batchSize?: number;
  readonly extensions?: CursorExtensions;
}

export interface CursorBatch {
  /** Zero-based within this segment. Bounds are absolute manifest positions. */
  readonly index: number;
  readonly startPosition: bigint;
  readonly endPositionExclusive: bigint;
  readonly pendingPositions: readonly bigint[];
}

export interface CoverageCursor {
  readonly schemaVersion: 1;
  readonly scope: HistoricalScope;
  readonly manifestRef: string;
  readonly manifestDigest: string;
  readonly policyVersion: number;
  readonly evidenceRef: string;
  readonly partitionCount: number;
  readonly partitionId: number;
  readonly partitionStart: bigint;
  readonly partitionEndExclusive: bigint;
  readonly segmentIndex: bigint | null;
  readonly batchSize: number;
  readonly batch: CursorBatch | null;
  /** Absolute resume position, or the exclusive end of a complete partition. */
  readonly nextPosition: bigint;
  /** Count of consecutive ready records from partitionStart. */
  readonly verifiedPrefix: bigint;
  readonly highestObservedPosition: bigint | null;
  readonly complete: boolean;
  readonly generation: bigint;
  readonly extensions: CursorExtensions | null;
  readonly operationId: string;
}

function extensionRefs(input: CursorExtensions | undefined): CursorExtensions | null {
  if (input === undefined) return null;
  if (!input || typeof input !== "object" || input.schemaVersion !== 1)
    throw new HistoryError("UNSUPPORTED_SCHEMA", "Unknown coverage cursor extension version");
  for (const key of Reflect.ownKeys(input))
    if (key !== "schemaVersion" && key !== "merkleFrontierRef" && key !== "archiveFrameRef") stale("Unknown cursor extension");
  const { merkleFrontierRef, archiveFrameRef } = input;
  return Object.freeze({
    schemaVersion: 1,
    ...(merkleFrontierRef === undefined ? {} : { merkleFrontierRef: label(merkleFrontierRef) }),
    ...(archiveFrameRef === undefined ? {} : { archiveFrameRef: label(archiveFrameRef) }),
  });
}

function readerContext(tracker: Coverage) {
  const trust = boundEvidence(tracker.expected, tracker.policy, {});
  if (trust.providerSet) return providerContext(trust.providerSet);
  return Array.from(trust.trustedReaders ?? [], ([reader, group]) => JSON.stringify([label(readerSource(reader)), label(group)])).sort();
}

export function batchBounds(segmentStart: bigint, partitionEnd: bigint, next: bigint, size: number) {
  const index = Math.floor(Number(next - segmentStart) / size);
  const startPosition = segmentStart + BigInt(index) * BigInt(size);
  const segmentEnd = segmentStart + BigInt(bitmapCapacity);
  let endPositionExclusive = startPosition + BigInt(size);
  if (endPositionExclusive > segmentEnd) endPositionExclusive = segmentEnd;
  if (endPositionExclusive > partitionEnd) endPositionExclusive = partitionEnd;
  return { index, startPosition, endPositionExclusive };
}

export function nextBatch(entries: ReadonlyMap<bigint, Entry>, segmentStart: bigint, partitionEnd: bigint, next: bigint, size: number): CursorBatch {
  const { index, startPosition, endPositionExclusive } = batchBounds(segmentStart, partitionEnd, next, size);
  const pendingPositions: bigint[] = [];
  for (let p = next; p < endPositionExclusive; p++) {
    const entry = entries.get(p);
    if (!entry || !ready(entry)) pendingPositions.push(p);
  }
  return Object.freeze({ index, startPosition, endPositionExclusive, pendingPositions: Object.freeze(pendingPositions) });
}

export function* findings(positions: readonly bigint[], entries: ReadonlyMap<bigint, Entry>) {
  for (const p of positions) {
    const e = entries.get(p)!;
    yield [p, e.revision, e.digest, e.verified, e.disputed, e.blocked, e.execution, e.parentSlot, e.previousBlockhash, e.transactionsHash];
  }
}

// Walk only the trusted shape. A saved value cannot inject getters, extra
// fields or decimal strings in place of exact bigint positions.
function matches(expected: unknown, saved: unknown): boolean {
  if (Object.is(expected, saved)) return true;
  if (!expected || typeof expected !== "object" || !saved || typeof saved !== "object") return false;
  if (Array.isArray(expected) !== Array.isArray(saved)) return false;
  const proto = Object.getPrototypeOf(saved);
  if (proto !== Object.getPrototypeOf(expected) && proto !== null) return false;
  const keys = Reflect.ownKeys(expected);
  if (Reflect.ownKeys(saved).length !== keys.length) return false;
  for (const key of keys) {
    const item = Object.getOwnPropertyDescriptor(saved, key);
    if (!item || !("value" in item) || !matches(Reflect.get(expected, key), item.value)) return false;
  }
  return true;
}

export async function buildCursor(
  tracker: Coverage,
  options: CoverageCursorOptions,
  resume?: { saved: unknown },
  entries: ReadonlyMap<bigint, Entry> = stateOf(tracker).entries,
): Promise<CoverageCursor> {
  const { limits } = stateOf(tracker);
  if (!options || typeof options !== "object") stale("Missing cursor configuration");
  const { partitionCount, partitionId, batchSize = limits.maxBatchRecords } = options;
  const evidenceRef = label(options.evidenceRef);
  const extensions = extensionRefs(options.extensions);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new HistoryError("INVALID_LIMIT", "Invalid cursor batch size");
  assertWithinLimit("maxBatchRecords", batchSize, limits);
  const layout = new CoveragePartitions(tracker.expected, partitionCount);
  const part = layout.partition(partitionId);
  if (tracker.expected.status !== "known") throw new HistoryError("MISSING_EVIDENCE", "Cursor requires known coverage");
  const { manifestRef } = tracker.expected;
  const start = part.startPosition,
    end = start + part.expectedRecords;
  const positions: bigint[] = [];
  let generation = 0n;
  for (const [p, entry] of entries) {
    if (p < start || p >= end) continue;
    positions.push(p);
    generation += entry.revision;
  }
  positions.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let next = start;
  for (const p of positions) {
    if (p !== next || !ready(entries.get(p)!)) break;
    next++;
  }
  const complete = next === end;
  const segmentIndex = complete ? null : layout.locate({ manifestRef, position: next }).segmentIndex;
  const batch = segmentIndex === null ? null : nextBatch(entries, start + segmentIndex * BigInt(bitmapCapacity), end, next, batchSize);
  const manifest = await manifestDigest(tracker.expected, limits, () => {});
  if (!manifest) throw new HistoryError("MISSING_EVIDENCE", "Missing cursor manifest digest");
  const stateHash = await hashList("THCV/findings/1", findings(positions, entries), () => {});
  const body = {
    schemaVersion: 1,
    scope: tracker.expected.scope,
    manifestRef,
    manifestDigest: manifest,
    policyVersion: tracker.policy.version,
    evidenceRef,
    partitionCount,
    partitionId,
    partitionStart: start,
    partitionEndExclusive: end,
    segmentIndex,
    batchSize,
    batch,
    nextPosition: next,
    verifiedPrefix: next - start,
    highestObservedPosition: positions.at(-1) ?? null,
    complete,
    generation,
    extensions,
  } as const;
  const operationId = await hashFields(["THCV/verify/1", body, tracker.policy, readerContext(tracker), stateHash]);
  const current = Object.freeze({ ...body, operationId });
  if (resume && !matches(current, resume.saved)) stale("Coverage cursor differs from current verification context or progress");
  // Entries are never removed and revisions only increase. A write in another
  // partition is harmless, but a mixed snapshot of this one cannot be used.
  let after = 0n;
  for (const [p, entry] of entries) if (p >= start && p < end) after += entry.revision;
  if (after !== generation) stale("Partition changed during cursor creation");
  return current;
}

/** Derive a partition head from live, indexed verification findings. */
export function createCoverageCursor(tracker: Coverage, options: CoverageCursorOptions): Promise<CoverageCursor> {
  return buildCursor(tracker, options);
}

/** Resume only after the host has replayed the corresponding coverage state. */
export function resumeCoverageCursor(tracker: Coverage, options: CoverageCursorOptions, saved: unknown): Promise<CoverageCursor> {
  return buildCursor(tracker, options, { saved });
}
