import { HistoryError } from "./errors.js";
import { assertWithinLimit, resolveVerificationLimits, type VerificationLimits } from "./limits.js";

export interface PositionInterval {
  readonly start: bigint;
  readonly endExclusive: bigint;
}

const limit = 1n << 64n;

function invalid(field: string): never {
  throw new HistoryError("INVALID_RECORD", "Invalid missing interval " + field, { field });
}

function checkRange(start: bigint, endExclusive: bigint) {
  if (typeof start !== "bigint" || typeof endExclusive !== "bigint" || start < 0n || endExclusive < start || endExclusive > limit) invalid("bounds");
}

function item(array: unknown[], index: number) {
  const descriptor = Object.getOwnPropertyDescriptor(array, index);
  if (!descriptor || !("value" in descriptor)) invalid("array");
  return descriptor.value as unknown;
}

function decimal(value: unknown) {
  if (typeof value !== "string" || value.length > 20 || !/^(0|[1-9][0-9]*)$/.test(value)) invalid("decimal");
  return BigInt(value);
}

/** A sorted set of disjoint half-open ranges over unsigned 64-bit positions. */
export class MissingIntervals {
  readonly #limits: VerificationLimits;
  readonly #ranges: PositionInterval[] = [];
  #count = 0n;
  #revision = 0n;

  constructor(limits: Partial<VerificationLimits> = {}) {
    this.#limits = resolveVerificationLimits(limits);
  }

  /** Number of intervals, independent of the number of positions. */
  get size() {
    return this.#ranges.length;
  }

  count() {
    return this.#count;
  }

  // First range whose exclusive end lies strictly beyond the position.
  #firstAfter(position: bigint) {
    let lo = 0,
      hi = this.#ranges.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.#ranges[mid]!.endExclusive <= position) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  contains(position: bigint) {
    if (typeof position !== "bigint" || position < 0n || position >= limit) invalid("position");
    const range = this.#ranges[this.#firstAfter(position)];
    return !!range && range.start <= position;
  }

  // Validate the final fragmentation before changing either the ranges or the count.
  #replace(first: number, after: number, replacement: PositionInterval[]) {
    assertWithinLimit("maxIntervals", this.#ranges.length - (after - first) + replacement.length, this.#limits);
    for (let i = first; i < after; i++) {
      const { start, endExclusive } = this.#ranges[i]!;
      this.#count -= endExclusive - start;
    }
    for (const range of replacement) {
      Object.freeze(range);
      this.#count += range.endExclusive - range.start;
    }
    this.#ranges.splice(first, after - first, ...replacement);
    this.#revision++;
  }

  addRange(start: bigint, endExclusive: bigint): void {
    checkRange(start, endExclusive);
    if (start === endExclusive) return;
    // Include a range ending at start so adjacent spans merge in either order.
    const first = this.#firstAfter(start - 1n);
    const left = this.#ranges[first];
    if (left && left.start <= start && left.endExclusive >= endExclusive) return;
    let after = first;
    while (after < this.#ranges.length && this.#ranges[after]!.start <= endExclusive) {
      const range = this.#ranges[after++]!;
      if (range.start < start) start = range.start;
      if (range.endExclusive > endExclusive) endExclusive = range.endExclusive;
    }
    this.#replace(first, after, [{ start, endExclusive }]);
  }

  removeRange(start: bigint, endExclusive: bigint): void {
    checkRange(start, endExclusive);
    if (start === endExclusive) return;
    const first = this.#firstAfter(start);
    const left = this.#ranges[first];
    if (!left || left.start >= endExclusive) return;
    let after = first + 1;
    while (after < this.#ranges.length && this.#ranges[after]!.start < endExclusive) after++;
    const right = this.#ranges[after - 1]!;
    const remaining: PositionInterval[] = [];
    if (left.start < start) remaining.push({ start: left.start, endExclusive: start });
    if (right.endExclusive > endExclusive) remaining.push({ start: endExclusive, endExclusive: right.endExclusive });
    this.#replace(first, after, remaining);
  }

  // Both set operations emit already ordered, separated runs in a single sweep.
  #append(start: bigint, endExclusive: bigint) {
    assertWithinLimit("maxIntervals", this.#ranges.length + 1, this.#limits);
    this.#ranges.push(Object.freeze({ start, endExclusive }));
    this.#count += endExclusive - start;
  }

  intersection(other: MissingIntervals): MissingIntervals {
    const result = new MissingIntervals(this.#limits);
    const right = other.#ranges;
    let i = 0,
      j = 0;
    while (i < this.#ranges.length && j < right.length) {
      const a = this.#ranges[i]!,
        b = right[j]!;
      const start = a.start > b.start ? a.start : b.start;
      const end = a.endExclusive < b.endExclusive ? a.endExclusive : b.endExclusive;
      if (start < end) result.#append(start, end);
      if (a.endExclusive <= b.endExclusive) i++;
      if (b.endExclusive <= a.endExclusive) j++;
    }
    return result;
  }

  difference(other: MissingIntervals): MissingIntervals {
    const result = new MissingIntervals(this.#limits);
    const right = other.#ranges;
    let j = 0;
    for (const { start, endExclusive } of this.#ranges) {
      let cursor = start;
      while (j < right.length && right[j]!.start < endExclusive) {
        const b = right[j]!;
        if (cursor < b.start) result.#append(cursor, b.start);
        if (cursor < b.endExclusive) cursor = b.endExclusive;
        if (cursor >= endExclusive) break;
        j++;
      }
      if (cursor < endExclusive) result.#append(cursor, endExclusive);
    }
    return result;
  }

  /** Yield at most one batch of range references per step. Restart after a mutation. */
  *iterate(batchSize = this.#limits.maxBatchRecords): IterableIterator<readonly PositionInterval[]> {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new HistoryError("INVALID_LIMIT", "Expected a positive interval batch size");
    assertWithinLimit("maxBatchRecords", batchSize, this.#limits);
    const revision = this.#revision;
    for (let i = 0; i < this.#ranges.length; i += batchSize) {
      yield Object.freeze(this.#ranges.slice(i, i + batchSize));
      if (revision !== this.#revision) throw new HistoryError("CONFLICTING_EVIDENCE", "Missing intervals changed during iteration");
    }
  }

  toJSON(): [string, string][] {
    return this.#ranges.map(({ start, endExclusive }) => [start.toString(), endExclusive.toString()]);
  }

  /** Accept only the canonical decimal pairs emitted by toJSON. Never repair imported data. */
  static fromJSON(value: unknown, limits: Partial<VerificationLimits> = {}): MissingIntervals {
    const result = new MissingIntervals(limits);
    if (!Array.isArray(value)) invalid("array");
    assertWithinLimit("maxIntervals", value.length, result.#limits);
    let previousEnd = -1n;
    for (let i = 0; i < value.length; i++) {
      const pair = item(value, i);
      if (!Array.isArray(pair) || pair.length !== 2) invalid("pair");
      const start = decimal(item(pair, 0)),
        end = decimal(item(pair, 1));
      checkRange(start, end);
      if (start === end || start <= previousEnd) invalid("order");
      result.#append(start, end);
      previousEnd = end;
    }
    return result;
  }
}
