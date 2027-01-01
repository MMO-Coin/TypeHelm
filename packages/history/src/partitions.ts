import { coverageCost } from "./adaptiveCoverage.js";
import { bitmapCapacity, type PackedBitmap } from "./bitmap.js";
import { HistoryError } from "./errors.js";
import { assertWithinLimit, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { acceptedManifest, limitsOf, type RecordPosition, type ResolvedCoverage } from "./manifest.js";
import {
  checkRepresentation,
  initialSegment,
  restoreSegment,
  updateSegment,
  type CoverageSegment,
  type SegmentAddress,
  type SegmentRepresentation,
  type SegmentSnapshot,
} from "./segments.js";

const width = BigInt(bitmapCapacity);

export interface PartitionInfo {
  readonly partitionId: number;
  readonly startPosition: bigint;
  readonly expectedRecords: bigint;
  readonly segmentCount: bigint;
}

/** Host-owned storage. Null means never written. Read errors must reject. */
export interface SegmentStore {
  load(address: SegmentAddress): SegmentSnapshot | null | Promise<SegmentSnapshot | null>;
  /** Compare the durable generation and acknowledge only after durable publication. */
  commit(snapshot: SegmentSnapshot, expectedGeneration: bigint): "committed" | "conflict" | Promise<"committed" | "conflict">;
}

interface Entry {
  address: SegmentAddress;
  current: CoverageSegment;
  durable: bigint;
  persistent?: SegmentRepresentation;
  busy: boolean;
}

function dirty(entry: Entry) {
  return entry.current.generation !== entry.durable;
}

function stale(): never {
  throw new HistoryError("STALE_CHECKPOINT", "Segment is busy, evicted or no longer current");
}

/** Fixed contiguous partitions with lazy, bounded segment residency. */
export class CoveragePartitions {
  readonly #count: number;
  readonly #manifestRef: string;
  readonly #total: bigint;
  readonly #base: bigint;
  readonly #extra: bigint;
  readonly #store: SegmentStore | undefined;
  readonly #limits: VerificationLimits;
  // Both collections are ordered by last use, oldest first.
  readonly #active = new Map<number, Map<bigint, Entry>>();
  readonly #resident = new Set<Entry>();

  constructor(expected: ResolvedCoverage, partitionCount: number, options: { store?: SegmentStore; limits?: Partial<VerificationLimits> } = {}) {
    const manifest = acceptedManifest(expected);
    if (expected.status !== "known") throw new HistoryError("MISSING_EVIDENCE", "Partitioning requires a known manifest total");
    if (!Number.isInteger(partitionCount) || partitionCount < 1 || partitionCount > 10_000)
      throw new HistoryError("INVALID_LIMIT", "Expected 1 to 10,000 logical partitions", { field: "partitionCount" });
    this.#count = partitionCount;
    this.#manifestRef = manifest.manifestRef;
    this.#total = expected.expectedRecords;
    this.#base = this.#total / BigInt(partitionCount);
    this.#extra = this.#total % BigInt(partitionCount);
    this.#limits = options.limits === undefined ? limitsOf(manifest) : resolveVerificationLimits(options.limits);
    this.#store = options.store;
  }

  get partitionCount() {
    return this.#count;
  }

  stats() {
    let dirtySegments = 0;
    for (const entry of this.#resident) if (dirty(entry)) dirtySegments++;
    return Object.freeze({ activePartitions: this.#active.size, activeSegments: this.#resident.size, dirtySegments });
  }

  partition(partitionId: number): PartitionInfo {
    if (!Number.isInteger(partitionId) || partitionId < 0 || partitionId >= this.#count) throw new HistoryError("INVALID_RECORD", "Invalid partition ID");
    const id = BigInt(partitionId);
    const startPosition = id * this.#base + (id < this.#extra ? id : this.#extra);
    const expectedRecords = this.#base + (id < this.#extra ? 1n : 0n);
    return Object.freeze({ partitionId, startPosition, expectedRecords, segmentCount: (expectedRecords + width - 1n) / width });
  }

  locate(claim: RecordPosition) {
    if (!claim || claim.manifestRef !== this.#manifestRef) throw new HistoryError("CONFLICTING_EVIDENCE", "Position belongs to another manifest");
    const { position } = claim;
    if (typeof position !== "bigint" || position < 0n || position >= this.#total) throw new HistoryError("INVALID_RECORD", "Position outside partition layout");
    // The first extra partitions each own one additional record. When base
    // is zero every valid position falls in this longer prefix.
    const boundary = this.#extra * (this.#base + 1n);
    const partitionId = Number(position < boundary ? position / (this.#base + 1n) : this.#extra + (position - boundary) / this.#base);
    const local = position - this.partition(partitionId).startPosition;
    return Object.freeze({ partitionId, segmentIndex: local / width, offset: Number(local % width) });
  }

  #address(partitionId: number, segmentIndex: bigint): SegmentAddress {
    const part = this.partition(partitionId);
    if (typeof segmentIndex !== "bigint" || segmentIndex < 0n || segmentIndex >= part.segmentCount)
      throw new HistoryError("INVALID_RECORD", "Segment outside partition");
    const local = segmentIndex * width;
    const remaining = part.expectedRecords - local;
    return Object.freeze({
      manifestRef: this.#manifestRef,
      partitionCount: this.#count,
      partitionId,
      segmentIndex,
      startPosition: part.startPosition + local,
      validPositions: Number(remaining < width ? remaining : width),
    });
  }

  #touch(entry: Entry) {
    const { partitionId, segmentIndex } = entry.address;
    const group = this.#active.get(partitionId) ?? new Map<bigint, Entry>();
    group.set(segmentIndex, entry);
    this.#active.delete(partitionId);
    this.#active.set(partitionId, group);
    this.#resident.delete(entry);
    this.#resident.add(entry);
  }

  #drop(entry: Entry) {
    const { partitionId, segmentIndex } = entry.address;
    const group = this.#active.get(partitionId)!;
    group.delete(segmentIndex);
    if (!group.size) this.#active.delete(partitionId);
    this.#resident.delete(entry);
  }

  #makeRoom(partitionId: number) {
    if (!this.#active.has(partitionId) && this.#active.size >= this.#limits.maxActivePartitions) {
      for (const group of this.#active.values()) {
        if ([...group.values()].some((e) => e.busy || dirty(e))) continue;
        for (const entry of group.values()) this.#drop(entry);
        return;
      }
      assertWithinLimit("maxActivePartitions", this.#active.size + 1, this.#limits);
    }
    if (this.#resident.size >= this.#limits.maxActiveSegments) {
      for (const entry of this.#resident) {
        if (!entry.busy && !dirty(entry)) return this.#drop(entry);
      }
      assertWithinLimit("maxActiveSegments", this.#resident.size + 1, this.#limits);
    }
  }

  async read(partitionId: number, segmentIndex: bigint): Promise<CoverageSegment> {
    const address = this.#address(partitionId, segmentIndex);
    const hit = this.#active.get(partitionId)?.get(segmentIndex);
    if (hit) {
      if (hit.busy) stale();
      this.#touch(hit);
      return hit.current;
    }
    this.#makeRoom(partitionId);
    const entry = { address, current: initialSegment(address, this.#limits), durable: 0n, busy: true };
    // Reserve both cache slots before awaiting the host.
    this.#touch(entry);
    try {
      if (this.#store) {
        const saved = await this.#store.load(address);
        if (saved !== null) entry.current = restoreSegment(address, saved, this.#limits);
      }
      entry.durable = entry.current.generation;
      entry.busy = false;
      return entry.current;
    } catch (error) {
      this.#drop(entry);
      throw error;
    }
  }

  #entry(current: CoverageSegment) {
    const entry = this.#active.get(current?.partitionId)?.get(current?.segmentIndex);
    if (!entry || entry.busy || entry.current !== current) stale();
    return entry;
  }

  /** Replace a detached retrieval backlog. This never advances verification. */
  update(current: CoverageSegment, missing: PackedBitmap, representation: SegmentRepresentation | "adaptive" = "bitmap"): CoverageSegment {
    const entry = this.#entry(current);
    entry.busy = true;
    try {
      const selected =
        representation === "adaptive" ? coverageCost(missing, this.#limits.maxIntervals, current.representation, this.#limits.maxInFlightBytes) : null;
      const next = updateSegment(current, missing, representation === "adaptive" ? selected!.live : representation, this.#limits);
      if (selected) entry.persistent = selected.persistent;
      else delete entry.persistent;
      entry.current = next;
      this.#touch(entry);
      return next;
    } finally {
      entry.busy = false;
    }
  }

  repack(current: CoverageSegment, representation: SegmentRepresentation): CoverageSegment {
    const entry = this.#entry(current);
    checkRepresentation(representation);
    if (current.representation === representation || !current.cardinality) {
      this.#touch(entry);
      return current;
    }
    return this.update(current, current.toBitmap(), representation);
  }

  async commit(current: CoverageSegment): Promise<void> {
    const entry = this.#entry(current);
    if (!dirty(entry)) return;
    if (!this.#store) throw new HistoryError("INVALID_CHECKPOINT_STORE", "A durable segment store is required to commit changes");
    entry.busy = true;
    try {
      const snapshot =
        entry.persistent && entry.persistent !== current.representation
          ? { ...updateSegment(current, current.toBitmap(), entry.persistent, this.#limits).snapshot(), generation: current.generation }
          : current.snapshot();
      const result = await this.#store.commit(snapshot, entry.durable);
      if (result === "conflict") stale();
      if (result !== "committed") throw new HistoryError("INVALID_CHECKPOINT_STORE", "Missing durable segment acknowledgement");
      entry.durable = current.generation;
      this.#touch(entry);
    } finally {
      entry.busy = false;
    }
  }
}
