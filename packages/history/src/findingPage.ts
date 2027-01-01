import { stale } from "./checkpoint.js";
import type { Coverage } from "./coverage.js";
import { parseEntry } from "./coverageCheckpoint.js";
import type { Entry } from "./coverageState.js";
import { ascii, hex } from "./digest.js";
import { putDigest } from "./findingDirectory.js";

// THFP1, context digest, partition-local page index, generation. Big-endian
// slots have implicit positions, so duplicates cannot be encoded.
const magic = [84, 72, 70, 80, 1];
const header = 53;
const stride = 125;
const max = (1n << 64n) - 1n;

export function pageCapacity(maxBytes: number) {
  return BigInt(Math.floor((maxBytes - header) / stride));
}

export function pageShape(start: bigint, end: bigint, capacity: bigint, index: bigint) {
  const first = start + index * capacity;
  if (index < 0n || capacity < 1n || first >= end) stale("Invalid finding page extent");
  const stop = first + capacity < end ? first + capacity : end;
  return { index, first, stop, size: header + Number(stop - first) * stride };
}

type Shape = ReturnType<typeof pageShape>;

function encode(entry: Entry) {
  if (entry.revision < 1n || entry.revision > max) stale("Invalid finding revision");
  const bytes = new Uint8Array(stride);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(0, entry.revision);
  putDigest(bytes, 8, entry.digest);
  let flags = Number(entry.verified) | (Number(entry.disputed) << 1) | (Number(entry.blocked) << 2);
  if (entry.execution === "successful") flags |= 8;
  if (entry.execution === "failed") flags |= 16;
  if (entry.parentSlot !== undefined) {
    flags |= 32;
    view.setBigUint64(41, entry.parentSlot);
  }
  if (entry.previousBlockhash !== undefined) {
    flags |= 64;
    bytes.set(ascii(entry.previousBlockhash), 49);
  }
  if (entry.transactionsHash !== undefined) {
    flags |= 128;
    putDigest(bytes, 93, entry.transactionsHash);
  }
  bytes[40] = flags;
  return bytes;
}

function decode(bytes: Uint8Array, tracker: Coverage, position: bigint, shape: Shape) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, stride);
  const revision = view.getBigUint64(0);
  if (!revision) {
    if (bytes.some(Boolean)) stale("Invalid empty finding");
    return undefined;
  }
  const flags = bytes[40]!;
  const previous = String.fromCharCode(...bytes.subarray(49, 93)).replace(/\x00+$/, "");
  const [, entry] = parseEntry(
    [
      String(position),
      String(revision),
      hex(bytes.subarray(8, 40)),
      !!(flags & 1),
      !!(flags & 2),
      !!(flags & 4),
      flags & 8 ? "successful" : flags & 16 ? "failed" : "unknown",
      flags & 32 ? String(view.getBigUint64(41)) : null,
      flags & 64 ? previous : null,
      flags & 128 ? hex(bytes.subarray(93)) : null,
    ],
    tracker,
    shape.first,
    shape.stop,
    position - 1n,
  );
  if (encode(entry).some((value, i) => value !== bytes[i])) stale("Noncanonical finding");
  return entry;
}

/** Only encoded bytes stay resident. Decode the requested slot on demand. */
export class FindingPage {
  readonly #bytes: Uint8Array;
  readonly #shape: Shape;
  #digest: string | null;
  #dirty = false;

  constructor(shape: Shape, context: string, saved: { bytes: Uint8Array; digest: string } | null) {
    this.#shape = shape;
    this.#digest = saved?.digest ?? null;
    const prefix = new Uint8Array(header);
    prefix.set(magic);
    putDigest(prefix, 5, context);
    new DataView(prefix.buffer).setBigUint64(37, shape.index);
    if (saved) {
      if (
        saved.bytes.length !== shape.size ||
        prefix.subarray(0, 45).some((v, i) => v !== saved.bytes[i]) ||
        !new DataView(saved.bytes.buffer, saved.bytes.byteOffset).getBigUint64(45)
      )
        stale("Unexpected finding page header");
      this.#bytes = saved.bytes;
    } else {
      this.#bytes = new Uint8Array(shape.size);
      this.#bytes.set(prefix);
    }
  }

  get dirty() {
    return this.#dirty;
  }
  get byteLength() {
    return this.#bytes.length;
  }

  #offset(position: bigint) {
    if (position < this.#shape.first || position >= this.#shape.stop) stale("Position outside finding page");
    return header + Number(position - this.#shape.first) * stride;
  }

  read(tracker: Coverage, position: bigint) {
    const offset = this.#offset(position);
    return decode(this.#bytes.subarray(offset, offset + stride), tracker, position, this.#shape);
  }

  write(position: bigint, entry: Entry) {
    const offset = this.#offset(position);
    this.#bytes.set(encode(entry), offset);
    this.#dirty = true;
  }

  async flush(replace: (index: bigint, previous: string | null, bytes: Uint8Array) => Promise<string>) {
    if (!this.#dirty) return;
    const bytes = this.#bytes.slice();
    const view = new DataView(bytes.buffer);
    const generation = view.getBigUint64(45);
    if (generation === max) stale("Finding generation exhausted");
    view.setBigUint64(45, generation + 1n);
    this.#digest = await replace(this.#shape.index, this.#digest, bytes);
    this.#bytes.set(bytes.subarray(0, header));
    this.#dirty = false;
  }
}
