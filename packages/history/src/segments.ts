import { PackedBitmap } from "./bitmap.js";
import { HistoryError } from "./errors.js";
import { MissingIntervals } from "./intervals.js";
import type { VerificationLimits } from "./limits.js";

export interface SegmentAddress {
  readonly manifestRef: string;
  readonly partitionCount: number;
  readonly partitionId: number;
  readonly segmentIndex: bigint;
  /** Absolute position in the accepted manifest. */
  readonly startPosition: bigint;
  readonly validPositions: number;
}

type Payload =
  | { representation: "empty"; data: null }
  | { representation: "interval"; data: [string, string][] }
  | { representation: "sparse"; data: Uint16Array }
  | { representation: "bitmap"; data: Uint8Array };

export type SegmentRepresentation = Payload["representation"];
interface Metadata extends SegmentAddress {
  readonly generation: bigint;
  readonly cardinality: number;
}
export type SegmentSnapshot = Metadata & Payload;

/** Immutable missing offsets. Exported payloads are independent copies. */
export interface CoverageSegment extends Metadata {
  readonly representation: SegmentRepresentation;
  has(offset: number): boolean;
  iterate(): IterableIterator<number>;
  toBitmap(): PackedBitmap;
  snapshot(): SegmentSnapshot;
}

type Contents = MissingIntervals | Uint16Array | PackedBitmap | null;

function invalid(field: string): never {
  throw new HistoryError("INVALID_RECORD", "Invalid coverage segment " + field, { field });
}

export function checkRepresentation(value: SegmentRepresentation) {
  if (value !== "empty" && value !== "interval" && value !== "sparse" && value !== "bitmap") invalid("representation");
}

function contains(data: Contents, offset: number): boolean {
  if (data === null) return false;
  if (data instanceof PackedBitmap) return data.has(offset);
  if (data instanceof MissingIntervals) return data.contains(BigInt(offset));
  let lo = 0,
    hi = data.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (data[mid]! < offset) lo = mid + 1;
    else hi = mid;
  }
  return data[lo] === offset;
}

function* offsets(data: Contents): IterableIterator<number> {
  if (data === null) return;
  if (data instanceof PackedBitmap) yield* data.iterate();
  else if (data instanceof Uint16Array) yield* data;
  else {
    for (const batch of data.iterate()) for (const range of batch) for (let i = Number(range.start); i < Number(range.endExclusive); i++) yield i;
  }
}

function payload(data: Contents): Payload {
  if (data === null) return { representation: "empty", data: null };
  if (data instanceof PackedBitmap) return { representation: "bitmap", data: data.toBytes() };
  if (data instanceof Uint16Array) return { representation: "sparse", data: data.slice() };
  return { representation: "interval", data: data.toJSON() };
}

function segment(address: SegmentAddress, generation: bigint, data: Contents): CoverageSegment {
  const cardinality = data === null ? 0 : data instanceof Uint16Array ? data.length : Number(data.count());
  const representation = data === null ? "empty" : data instanceof Uint16Array ? "sparse" : data instanceof PackedBitmap ? "bitmap" : "interval";
  // Copy only the address fields. A prior segment may also carry methods and metadata.
  const { manifestRef, partitionCount, partitionId, segmentIndex, startPosition, validPositions } = address;
  const meta = { manifestRef, partitionCount, partitionId, segmentIndex, startPosition, validPositions, generation, cardinality };
  return Object.freeze({
    ...meta,
    representation,
    has(offset: number) {
      if (!Number.isInteger(offset) || offset < 0 || offset >= validPositions) invalid("offset");
      return contains(data, offset);
    },
    iterate: () => offsets(data),
    toBitmap() {
      if (data instanceof PackedBitmap) return PackedBitmap.fromBytes(data.toBytes(), validPositions);
      const bits = new PackedBitmap(validPositions);
      if (data instanceof MissingIntervals) {
        for (const batch of data.iterate()) for (const range of batch) bits.addRange(Number(range.start), Number(range.endExclusive));
      } else if (data) for (const offset of data) bits.add(offset);
      return bits;
    },
    snapshot: () => ({ ...meta, ...payload(data) }),
  });
}

/** An unseen segment has no retrieval evidence. Reserve it as one missing run. */
export function initialSegment(address: SegmentAddress, limits: VerificationLimits): CoverageSegment {
  const runs = new MissingIntervals(limits);
  runs.addRange(0n, BigInt(address.validPositions));
  return segment(address, 0n, runs);
}

function asIntervals(bits: PackedBitmap, limits: VerificationLimits) {
  const runs = new MissingIntervals(limits);
  let start = -1,
    end = 0;
  for (const offset of bits.iterate()) {
    if (offset !== end && start >= 0) {
      runs.addRange(BigInt(start), BigInt(end));
      start = -1;
    }
    if (start < 0) start = offset;
    end = offset + 1;
  }
  if (start >= 0) runs.addRange(BigInt(start), BigInt(end));
  return runs;
}

/** Build the entire replacement before publishing a generation. */
export function updateSegment(
  current: CoverageSegment,
  input: PackedBitmap,
  representation: SegmentRepresentation,
  limits: VerificationLimits,
): CoverageSegment {
  if (!(input instanceof PackedBitmap) || input.validPositions !== current.validPositions) invalid("validPositions");
  checkRepresentation(representation);
  const bits = PackedBitmap.fromBytes(input.toBytes(), current.validPositions);
  if (!bits.count()) representation = "empty";
  else if (representation === "empty") invalid("representation");
  if (representation === current.representation && bits.count() === current.cardinality) {
    let same = true;
    for (const offset of bits.iterate())
      if (!current.has(offset)) {
        same = false;
        break;
      }
    if (same) return current;
  }
  const generation = current.generation + 1n;
  if (generation >= 1n << 64n) invalid("generation");
  switch (representation) {
    case "empty":
      return segment(current, generation, null);
    case "interval":
      return segment(current, generation, asIntervals(bits, limits));
    case "sparse":
      return segment(current, generation, Uint16Array.from(bits.iterate()));
    case "bitmap":
      return segment(current, generation, bits);
  }
}

/** The cache supplies the expected address, never the backing store. */
export function restoreSegment(address: SegmentAddress, saved: SegmentSnapshot, limits: VerificationLimits): CoverageSegment {
  if (!saved || typeof saved !== "object") invalid("snapshot");
  for (const key of Object.keys(address) as (keyof SegmentAddress)[])
    if (saved[key] !== address[key]) throw new HistoryError("CONFLICTING_EVIDENCE", "Stored segment belongs to another address", { field: key });
  const { generation, cardinality, representation, data } = saved;
  if (typeof generation !== "bigint" || generation <= 0n || generation >= 1n << 64n) invalid("generation");
  let contents: Contents;
  switch (representation) {
    case "empty":
      if (data !== null) invalid("empty");
      contents = null;
      break;
    case "interval": {
      const runs = MissingIntervals.fromJSON(data, limits);
      for (const batch of runs.iterate()) for (const run of batch) if (run.endExclusive > BigInt(address.validPositions)) invalid("interval");
      contents = runs;
      break;
    }
    case "sparse": {
      if (!(data instanceof Uint16Array) || !ArrayBuffer.isView(data) || Reflect.get(Uint16Array.prototype, "length", data) > address.validPositions)
        invalid("sparse");
      let sorted: Uint16Array;
      try {
        sorted = new Uint16Array(data);
      } catch {
        invalid("sparse");
      }
      for (let i = 0; i < sorted.length; i++) if (sorted[i]! >= address.validPositions || (i && sorted[i - 1]! >= sorted[i]!)) invalid("sparse");
      contents = sorted;
      break;
    }
    case "bitmap":
      contents = PackedBitmap.fromBytes(data, address.validPositions);
      break;
    default:
      invalid("representation");
  }
  const restored = segment(address, generation, contents);
  if (restored.cardinality !== cardinality || (!cardinality && representation !== "empty")) invalid("cardinality");
  return restored;
}
