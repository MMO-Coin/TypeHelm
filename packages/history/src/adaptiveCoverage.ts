import type { PackedBitmap } from "./bitmap.js";
import type { SegmentRepresentation } from "./segments.js";
import { HistoryError } from "./errors.js";

function digits(n: number) {
  return n < 10 ? 1 : n < 100 ? 2 : n < 1000 ? 3 : n < 10000 ? 4 : 5;
}
/** Payload bytes with one tag byte. The address and generation are common to all encodings. */
export function coverageCost(bits: PackedBitmap, maxIntervals = 65536, previous?: SegmentRepresentation, maxBytes = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(maxIntervals) || maxIntervals < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new HistoryError("INVALID_LIMIT", "Invalid segment budget");
  let runs = 0,
    start = -1,
    end = 0,
    intervalBytes = 2;
  function flush() {
    if (start < 0) return;
    intervalBytes += 7 + digits(start) + digits(end) + (runs ? 1 : 0);
    runs++;
  }
  for (const i of bits.iterate()) {
    if (start < 0 || i !== end) {
      flush();
      start = i;
    }
    end = i + 1;
  }
  flush();
  const cardinality = Number(bits.count());
  const bytes = {
    empty: cardinality ? Infinity : 1,
    sparse: 1 + 2 * cardinality,
    interval: runs > maxIntervals ? Infinity : 1 + intervalBytes,
    bitmap: 1 + Math.ceil(bits.validPositions / 8),
  };
  let persistent: SegmentRepresentation = "empty";
  for (const kind of ["interval", "sparse", "bitmap"] as const) if (bytes[kind] < bytes[persistent]) persistent = kind;
  if (bytes[persistent] > maxBytes) throw new HistoryError("LIMIT_EXCEEDED", "Segment exceeds byte budget");
  // Defer conversions saving less than one eighth. Persistence ignores cache history.
  const live = cardinality && previous && bytes[previous] <= maxBytes && bytes[previous] * 7 <= bytes[persistent] * 8 ? previous : persistent;
  return { runs, cardinality, bytes, live, persistent };
}
