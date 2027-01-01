import { archiveSession, footer, footerSize, header, mismatch, pin, type ArchiveOptions, type ArchiveRecords, type VerifiedArchive } from "./archive.js";
import { byteView } from "./canonical.js";
import { stale } from "./checkpoint.js";
import { compressFrame, expandFrame, prefixLimit } from "./compression.js";
import type { CompressionStore } from "./compressionStore.js";
import { hashFields, sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import type { MerkleRoot } from "./frontier.js";
import { assertWithinLimit } from "./limits.js";

export interface CompressedArchive extends VerifiedArchive {
  /** Stream the complete verified archive from its immutable parts. */
  open(): AsyncIterableIterator<Uint8Array>;
}
export type CompressionSource = (nextIndex: bigint) => ArchiveRecords | Promise<ArchiveRecords>;

/** Restore the prefix from local parts, then fetch only the uncommitted suffix.
 * The final part is withheld until the source ends and its pinned root matches. */
export async function compressHistoricalArchive(
  open: CompressionSource,
  expected: MerkleRoot,
  options: ArchiveOptions,
  store: CompressionStore,
): Promise<CompressedArchive> {
  const pinned = pin(expected);
  const { accumulator, appendFrame, bindingOf, check, budget, limits, ratio, codec } = archiveSession(options);
  if (codec === 0) throw new HistoryError("UNSUPPORTED_SCHEMA", "Compression recovery requires prefix-rle", { field: "compression" });
  check();
  const binding = await bindingOf();
  if (binding.treeId !== pinned.treeId || binding.contextHash !== pinned.contextHash) mismatch("context");
  const start = header(binding.bytes, 1);
  const id = "THAR/1/1/" + pinned.hash;
  let total = BigInt(start.length + footerSize),
    decoded = total;
  budget(total, pinned.leafCount, decoded);
  check();
  const next = await store.nextIndex(id);
  if (typeof next !== "bigint" || next < 0n || next > pinned.leafCount) stale("Invalid compression cursor");
  const maxPart = limits.maxRecordBytes + 12;
  let previous: Uint8Array = new Uint8Array();
  let chain = id;
  async function read(index: bigint) {
    check();
    const part = await store.read(id, index, maxPart);
    check();
    if (!part) stale("Missing compression part");
    const view = byteView(part.bytes, "compressionPart");
    if (view.length > maxPart) throw new HistoryError("LIMIT_EXCEEDED", "Oversized compression part", { actual: view.length, allowed: maxPart });
    const bytes = view.slice();
    const digest = await sha256(bytes);
    if (bytes.length <= 12 || digest !== part.digest) stale("Corrupt compression part");
    const fields = new DataView(bytes.buffer);
    const size = fields.getUint32(0, true);
    assertWithinLimit("maxRecordBytes", size, limits);
    if (fields.getUint32(8, true) !== bytes.length - 12) stale("Invalid compression part length");
    return { bytes, digest, size, prefix: fields.getUint32(4, true) };
  }

  for (let index = 0n; index < next; index++) {
    const { bytes, digest, size, prefix } = await read(index);
    total += BigInt(bytes.length);
    decoded += 4n + BigInt(size);
    budget(total, pinned.leafCount, decoded);
    const frame = expandFrame(size, prefix, bytes.subarray(12), previous, ratio);
    await accumulator.append(frame);
    previous = frame.slice(0, prefixLimit);
    chain = await hashFields([chain, digest]);
  }

  async function save(index: bigint, bytes: Uint8Array) {
    const digest = await sha256(bytes);
    check();
    const outcome = await store.append(id, index, { bytes, digest });
    if (outcome !== "committed" && outcome !== "duplicate") stale("Conflicting compression part");
    chain = await hashFields([chain, digest]);
    check();
  }

  check();
  let finalPart: Uint8Array | undefined;
  if (next < pinned.leafCount || next === 0n) {
    const source = await open(next);
    check();
    for await (const record of source) {
      check();
      const index = accumulator.leafCount;
      if (index >= pinned.leafCount) mismatch("recordCount");
      const frame = await appendFrame(record);
      decoded += 4n + BigInt(frame.length);
      budget(total, pinned.leafCount, decoded);
      const { length, payload } = compressFrame(frame, previous, ratio);
      previous = frame.slice(0, prefixLimit);
      total += BigInt(length.length + payload.length);
      budget(total, pinned.leafCount);
      const bytes = new Uint8Array(length.length + payload.length);
      bytes.set(length);
      bytes.set(payload, length.length);
      if (accumulator.leafCount === pinned.leafCount) finalPart = bytes;
      else await save(index, bytes);
    }
  }
  check();
  if (accumulator.leafCount !== pinned.leafCount) mismatch("recordCount");
  const root = await accumulator.root();
  if (root.hash !== pinned.hash) mismatch("root");
  if (finalPart) await save(root.leafCount - 1n, finalPart);

  async function* output() {
    check();
    yield start.slice();
    let replay = id;
    let exported = BigInt(start.length + footerSize);
    for (let i = 0n; i < root.leafCount; i++) {
      const { bytes, digest } = await read(i);
      exported += BigInt(bytes.length);
      if (exported > total) stale("Compression part exceeds the verified archive size");
      replay = await hashFields([replay, digest]);
      check();
      yield bytes.subarray(0, 12);
      check();
      yield bytes.subarray(12);
    }
    check();
    if (exported !== total || replay !== chain) stale("Compression parts changed during export");
    yield footer(root);
  }
  return Object.freeze({ schemaVersion: 1, archiveIntegrity: "matched", root, byteLength: total, open: output });
}
