import { byteView } from "./canonical.js";
import { HistoryError } from "./errors.js";

export const bitmapCapacity = 65_536;

function invalid(field: string): never {
  throw new HistoryError("INVALID_RECORD", "Invalid packed bitmap " + field, { field });
}

// Counts for the 256 possible byte values, shared by all segments.
const weights = new Uint8Array(256);
for (let i = 1; i < weights.length; i++) weights[i] = weights[i >>> 1]! + (i & 1);

/** One segment, least significant bit first in each byte. All offsets are local. */
export class PackedBitmap {
  readonly #validPositions: number;
  readonly #bytes: Uint8Array;
  #count = 0;

  constructor(validPositions = bitmapCapacity) {
    if (!Number.isInteger(validPositions) || validPositions < 0 || validPositions > bitmapCapacity) invalid("validPositions");
    this.#validPositions = validPositions;
    this.#bytes = new Uint8Array(Math.ceil(validPositions / 8));
  }

  get validPositions() {
    return this.#validPositions;
  }

  count() {
    return this.#count;
  }

  #check(position: number) {
    if (!Number.isInteger(position) || position < 0 || position >= this.#validPositions) invalid("position");
  }

  has(position: number) {
    this.#check(position);
    return (this.#bytes[position >>> 3]! & (1 << (position & 7))) !== 0;
  }

  #write(index: number, value: number) {
    const before = this.#bytes[index]!;
    this.#count += weights[value]! - weights[before]!;
    this.#bytes[index] = value;
  }

  add(position: number) {
    this.#check(position);
    const i = position >>> 3;
    this.#write(i, this.#bytes[i]! | (1 << (position & 7)));
  }

  remove(position: number) {
    this.#check(position);
    const i = position >>> 3;
    this.#write(i, this.#bytes[i]! & ~(1 << (position & 7)));
  }

  #updateRange(start: number, endExclusive: number, add: boolean) {
    if (!Number.isInteger(start) || !Number.isInteger(endExclusive) || start < 0 || endExclusive < start || endExclusive > this.#validPositions)
      invalid("range");
    if (start === endExclusive) return;
    const first = start >>> 3,
      last = (endExclusive - 1) >>> 3;
    for (let i = first; i <= last; i++) {
      // Keep bits outside [low, high) intact, including unused final bits.
      const low = i === first ? start & 7 : 0;
      const high = i === last ? ((endExclusive - 1) & 7) + 1 : 8;
      const mask = (1 << high) - (1 << low);
      const before = this.#bytes[i]!;
      this.#write(i, add ? before | mask : before & ~mask);
    }
  }

  addRange(start: number, endExclusive: number) {
    this.#updateRange(start, endExclusive, true);
  }

  removeRange(start: number, endExclusive: number) {
    this.#updateRange(start, endExclusive, false);
  }

  /** Snapshot on first read, then yield set positions in ascending order. */
  *iterate(): IterableIterator<number> {
    const snapshot = this.#bytes.slice();
    for (let i = 0; i < snapshot.length; i++) {
      let bits = snapshot[i]!;
      while (bits) {
        const lowest = bits & -bits;
        yield i * 8 + 31 - Math.clz32(lowest);
        bits ^= lowest;
      }
    }
  }

  #combine(other: PackedBitmap, combine: (a: number, b: number) => number) {
    if (!(other instanceof PackedBitmap) || !(#bytes in other) || other.#validPositions !== this.#validPositions) invalid("operand");
    const result = new PackedBitmap(this.#validPositions);
    for (let i = 0; i < this.#bytes.length; i++) result.#write(i, combine(this.#bytes[i]!, other.#bytes[i]!));
    return result;
  }

  union(other: PackedBitmap): PackedBitmap {
    return this.#combine(other, (a, b) => a | b);
  }

  intersection(other: PackedBitmap): PackedBitmap {
    return this.#combine(other, (a, b) => a & b);
  }

  difference(other: PackedBitmap): PackedBitmap {
    return this.#combine(other, (a, b) => a & ~b);
  }

  toBytes(): Uint8Array {
    return this.#bytes.slice();
  }

  /** The host supplies the logical length. Raw bytes contain no segment metadata. */
  static fromBytes(input: Uint8Array, validPositions = bitmapCapacity): PackedBitmap {
    const result = new PackedBitmap(validPositions);
    const bytes = byteView(input, "bitmap");
    if (bytes.length !== result.#bytes.length) invalid("length");
    result.#bytes.set(bytes);
    const used = validPositions & 7;
    if (used && result.#bytes[result.#bytes.length - 1]! >>> used) invalid("padding");
    for (const byte of result.#bytes) result.#count += weights[byte]!;
    return result;
  }
}
