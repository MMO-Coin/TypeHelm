import { invalidArchive } from "./archiveReader.js";
import { HistoryError } from "./errors.js";
import { sameBytes } from "./signatures.js";

export type ArchiveCompression = "none" | "prefix-rle";

// Keep only the first 256 bytes of the preceding frame as a dictionary.
export const prefixLimit = 256;
export const maxRatio = 64;

export function compressionSettings(codec: ArchiveCompression | undefined, ratio: number = maxRatio) {
  if (codec !== undefined && codec !== "none" && codec !== "prefix-rle")
    throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported archive compression", { field: "compression" });
  if (!Number.isSafeInteger(ratio) || ratio < 1 || ratio > maxRatio)
    throw new HistoryError("INVALID_LIMIT", "Invalid expansion ratio", { field: "maxExpansionRatio" });
  return { codec: codec === undefined ? undefined : codec === "none" ? 0 : 1, ratio };
}

function shared(frame: Uint8Array, previous: Uint8Array) {
  const bound = Math.min(frame.length, previous.length, prefixLimit);
  let size = 0;
  while (size < bound && frame[size] === previous[size]) size++;
  return size;
}

// Greedy PackBits packets. Runs of two stay in literal packets. If the
// encoded suffix cannot win, stop and use its original bytes.
function pack(input: Uint8Array) {
  const out = new Uint8Array(input.length);
  let start = 0,
    used = 0;
  function run(at: number) {
    let end = at + 1;
    while (end < input.length && end - at < 128 && input[at] === input[end]) end++;
    return end - at;
  }
  while (start < input.length) {
    const length = run(start);
    if (length >= 3) {
      if (used + 2 >= out.length) return input;
      out[used++] = 257 - length;
      out[used++] = input[start]!;
      start += length;
    } else {
      let end = start + 1;
      while (end < input.length && end - start < 128 && run(end) < 3) end++;
      const size = end - start;
      if (used + 1 + size >= out.length) return input;
      out[used++] = size - 1;
      out.set(input.subarray(start, end), used);
      used += size;
      start = end;
    }
  }
  return out.subarray(0, used);
}

export function checkSizes(size: number, prefix: number, stored: number, previous: Uint8Array, ratio: number) {
  if (prefix > previous.length || prefix > prefixLimit || prefix >= size || !stored || stored > size - prefix) invalidArchive("compressedLengths");
  // A two-byte packet expands to at most 128 bytes. The two additional
  // u32 fields cover even a full 256-byte prefix at the default bound.
  if (size > (stored + 8) * ratio)
    throw new HistoryError("LIMIT_EXCEEDED", "Archive expansion ratio exceeded", {
      field: "maxExpansionRatio",
      allowed: ratio,
      actual: Math.ceil(size / (stored + 8)),
    });
}

/** The writer and the restart prefix check must use exactly the same bytes. */
export function storedFrame(frame: Uint8Array, previous: Uint8Array, compressed: boolean, ratio: number) {
  if (compressed) return compressFrame(frame, previous, ratio);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, frame.length, true);
  return { length, payload: frame };
}

export function compressFrame(frame: Uint8Array, previous: Uint8Array, ratio: number) {
  const prefix = shared(frame, previous);
  const payload = pack(frame.subarray(prefix));
  checkSizes(frame.length, prefix, payload.length, previous, ratio);
  const length = new Uint8Array(12);
  const fields = new DataView(length.buffer);
  fields.setUint32(0, frame.length, true);
  fields.setUint32(4, prefix, true);
  fields.setUint32(8, payload.length, true);
  return { length, payload };
}

export function expandFrame(size: number, prefix: number, input: Uint8Array, previous: Uint8Array, ratio: number) {
  checkSizes(size, prefix, input.length, previous, ratio);
  const frame = new Uint8Array(size);
  frame.set(previous.subarray(0, prefix));
  const suffix = frame.subarray(prefix);
  if (input.length === suffix.length) suffix.set(input);
  else {
    let pos = 0,
      written = 0;
    while (pos < input.length) {
      const tag = input[pos++]!;
      const literal = tag < 128;
      const count = literal ? tag + 1 : 257 - tag;
      const take = literal ? count : 1;
      if (tag === 128 || tag === 255 || count > suffix.length - written || take > input.length - pos) invalidArchive("compressedPacket");
      if (literal) suffix.set(input.subarray(pos, pos + count), written);
      else suffix.fill(input[pos]!, written, written + count);
      pos += take;
      written += count;
    }
    if (written !== suffix.length) invalidArchive("decodedLength");
  }
  if (shared(frame, previous) !== prefix || !sameBytes(pack(suffix), input)) invalidArchive("noncanonicalCompression");
  return frame;
}
