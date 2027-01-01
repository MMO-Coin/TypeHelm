import { ArchiveReader, invalidArchive, type ArchiveSource } from "./archiveReader.js";
import { decodeHistoricalRecord } from "./canonical.js";
import { compressionSettings, checkSizes, storedFrame, expandFrame, prefixLimit, type ArchiveCompression } from "./compression.js";
import { HistoryError } from "./errors.js";
import { capacity, isDigest, type MerkleRoot, type MerkleSnapshot } from "./frontier.js";
import { assertWithinLimit, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { createMerkleBuilder, type MerkleLeaf, type MerkleOptions } from "./merkle.js";
import { sameBytes } from "./signatures.js";
import type { CanonicalRecordId, HistoricalRecord } from "./types.js";

export type { ArchiveSource } from "./archiveReader.js";
export interface ArchiveOptions extends MerkleOptions {
  /** Write raw by default. Readers accept both unless explicitly constrained. */
  readonly compression?: ArchiveCompression;
  readonly maxDecodedArchiveBytes?: bigint;
  readonly maxExpansionRatio?: number;
  readonly maxArchiveBytes?: bigint;
  readonly maxArchiveRecords?: bigint;
}

export interface VerifiedArchive {
  readonly schemaVersion: 1;
  readonly archiveIntegrity: "matched";
  readonly root: MerkleRoot;
  readonly byteLength: bigint;
}

/** Keep staged rows private until commit. Rollback must discard all provisional rows. */
export interface ArchiveSink {
  stage(record: HistoricalRecord, index: bigint): void | Promise<void>;
  commit(archive: VerifiedArchive): void | Promise<void>;
  rollback(): void | Promise<void>;
}

type Input = HistoricalRecord | Uint8Array;
export type ArchiveRecords = Iterable<Input> | AsyncIterable<Input>;

// THAR, archive version, codec (raw), THRC version, THMR version.
const prefix = Uint8Array.of(0x54, 0x48, 0x41, 0x52, 1, 0, 1, 1);
const headerSize = 10;
export const footerSize = 44;

export function header(context: Uint8Array, codec: number) {
  const bytes = new Uint8Array(headerSize + context.length);
  bytes.set(prefix);
  bytes[5] = codec;
  new DataView(bytes.buffer).setUint16(8, context.length, true);
  bytes.set(context, headerSize);
  return bytes;
}

export function footer(root: MerkleRoot) {
  // The initial zero u32 terminates the sequence of nonempty records.
  const bytes = new Uint8Array(footerSize);
  new DataView(bytes.buffer).setBigUint64(4, root.leafCount, true);
  for (let i = 0; i < 32; i++) bytes[12 + i] = Number.parseInt(root.hash.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

export function mismatch(field: string): never {
  throw new HistoryError("ARCHIVE_INTEGRITY_MISMATCH", "History archive mismatch: " + field, { field });
}

export function cap(value: bigint | undefined, field: string) {
  if (value === undefined) return capacity - 1n;
  if (typeof value !== "bigint" || value < 0n || value >= capacity) throw new HistoryError("INVALID_LIMIT", "Invalid archive limit: " + field, { field });
  return value;
}

export function archiveSession(options: ArchiveOptions, seed?: ArchiveSeed) {
  const tree = createMerkleBuilder(options, undefined, seed);
  const { codec, ratio } = compressionSettings(options.compression, options.maxExpansionRatio);
  const maxBytes = cap(options.maxArchiveBytes, "maxArchiveBytes");
  const maxDecoded = options.maxDecodedArchiveBytes === undefined ? maxBytes : cap(options.maxDecodedArchiveBytes, "maxDecodedArchiveBytes");
  const maxRecords = cap(options.maxArchiveRecords, "maxArchiveRecords");
  function bound(field: string, actual: bigint, allowed: bigint) {
    if (actual > allowed) throw new HistoryError("LIMIT_EXCEEDED", "Archive limit exceeded: " + field, { field, actual });
  }
  function budget(bytes: bigint, count: bigint, decoded?: bigint) {
    bound("maxArchiveBytes", bytes, maxBytes);
    bound("maxArchiveRecords", count, maxRecords);
    if (decoded !== undefined) bound("maxDecodedArchiveBytes", decoded, maxDecoded);
  }
  return { ...tree, budget, codec, ratio };
}

/** Write a deterministic archive in one pass. Only a complete stream has a footer. */
export async function* encodeHistoricalArchive(records: ArchiveRecords, options: ArchiveOptions): AsyncGenerator<Uint8Array> {
  const { accumulator, appendFrame, bindingOf, check, budget, codec, ratio } = archiveSession(options);
  check();
  const context = await bindingOf();
  const start = header(context.bytes, codec ?? 0);
  let total = BigInt(start.length + footerSize);
  let decoded = total;
  let previous: Uint8Array = new Uint8Array();
  budget(total, 0n, decoded);
  check();
  yield start;
  check();
  for await (const record of records) {
    check();
    budget(total, accumulator.leafCount + 1n);
    const frame = await appendFrame(record);
    decoded += 4n + BigInt(frame.length);
    budget(total, accumulator.leafCount, decoded);
    const { length, payload } = storedFrame(frame, previous, codec === 1, ratio);
    if (codec === 1) previous = frame.slice(0, prefixLimit);
    total += BigInt(length.length + payload.length);
    budget(total, accumulator.leafCount);
    check();
    yield length;
    check();
    yield payload;
    check();
  }
  yield footer(await accumulator.root());
}

// Copy only primitive pin fields before any asynchronous input can alter them.
export function pin(expected: MerkleRoot) {
  if (!expected) throw new HistoryError("MISSING_EVIDENCE", "Archive verification requires a pinned Merkle root");
  const { schemaVersion, algorithm, treeId, contextHash, leafCount, hash } = expected;
  if (
    schemaVersion !== 1 ||
    algorithm !== "sha256" ||
    !isDigest(hash) ||
    !isDigest(contextHash) ||
    typeof leafCount !== "bigint" ||
    leafCount < 0n ||
    leafCount >= capacity
  )
    mismatch("expectedRoot");
  return Object.freeze({ schemaVersion, algorithm, treeId, contextHash, leafCount, hash });
}

export interface ArchiveBoundary {
  offset: bigint;
  decoded: bigint;
  compression: ArchiveCompression;
  prefix: Uint8Array;
  snapshot(): Promise<MerkleSnapshot>;
}
export interface ArchiveSeed extends Omit<ArchiveBoundary, "snapshot"> {
  snapshot: MerkleSnapshot;
  last: CanonicalRecordId;
}

// Only catalog production may inspect an unpinned part. Every public archive
// reader still requires a trusted root. Leaves remain provisional through EOF.
export async function scanArchivePart(
  source: ArchiveSource,
  pinned: MerkleRoot | null,
  options: ArchiveOptions,
  visit?: (leaf: MerkleLeaf, index: bigint, limits: VerificationLimits, boundary: ArchiveBoundary) => void | Promise<void>,
  maxChunkBytes?: number,
  seed?: ArchiveSeed,
) {
  const { accumulator, appendLeaf, bindingOf, check, budget, limits, codec, ratio, finish } = archiveSession(options, seed);
  check();
  const binding = await bindingOf();
  if (pinned && (binding.treeId !== pinned.treeId || binding.contextHash !== pinned.contextHash)) mismatch("context");
  const base = seed?.offset ?? 0n;
  let total = seed ? base + BigInt(footerSize) : BigInt(headerSize + binding.bytes.length + footerSize);
  let decoded = seed ? seed.decoded + BigInt(footerSize) : total;
  let previous: Uint8Array = seed?.prefix ?? new Uint8Array();
  budget(total, pinned?.leafCount ?? 0n, decoded);
  // Check actual bytes before copying each chunk as well as declared frame
  // sizes before allocating. The two checks cover different input boundaries.
  const readerLimits = maxChunkBytes === undefined ? limits : { ...limits, maxInFlightBytes: Math.min(limits.maxInFlightBytes, maxChunkBytes) };
  const reader = new ArchiveReader(source, readerLimits, check, (bytes) => budget(base + bytes, pinned?.leafCount ?? accumulator.leafCount));
  try {
    let compressed = seed?.compression === "prefix-rle";
    if (!seed) {
      const start = await reader.read(headerSize);
      if (!sameBytes(start.subarray(0, 4), prefix.subarray(0, 4))) invalidArchive("magic");
      for (const [offset, field] of ["archiveVersion", "codec", "recordVersion", "treeVersion"].entries()) {
        const version = start[4 + offset]!;
        if (field === "codec" && version === 1) continue;
        if (version !== prefix[4 + offset]) throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported history archive " + field, { field, version });
      }
      if (codec !== undefined && codec !== start[5]) mismatch("codec");
      // Compare the normalized local context verbatim. No input-supplied JSON
      // or length controls scope selection, manifest trust or allocation.
      if (new DataView(start.buffer).getUint16(8, true) !== binding.bytes.length) invalidArchive("contextLength");
      if (!sameBytes(await reader.read(binding.bytes.length), binding.bytes)) mismatch("context");
      compressed = start[5] === 1;
    }
    const compression: ArchiveCompression = compressed ? "prefix-rle" : "none";
    const snapshot = async () => (await finish()).snapshot;
    while (true) {
      const size = new DataView((await reader.read(4)).buffer).getUint32(0, true);
      if (!size) break;
      assertWithinLimit("maxRecordBytes", size, limits);
      const index = accumulator.leafCount;
      if (pinned && index >= pinned.leafCount) mismatch("recordCount");
      decoded += 4n + BigInt(size);
      total += compressed ? 12n : 4n;
      budget(total, index + 1n, decoded);
      let frame: Uint8Array;
      if (compressed) {
        const lengths = new DataView((await reader.read(8)).buffer);
        const common = lengths.getUint32(0, true),
          stored = lengths.getUint32(4, true);
        checkSizes(size, common, stored, previous, ratio);
        total += BigInt(stored);
        budget(total, index + 1n);
        frame = expandFrame(size, common, await reader.read(stored), previous, ratio);
        previous = frame.slice(0, prefixLimit);
      } else {
        total += BigInt(size);
        budget(total, index + 1n);
        frame = await reader.read(size);
      }
      const leaf = await appendLeaf(frame);
      check();
      if (visit)
        await visit(leaf, index, limits, { offset: base + reader.position, decoded: decoded - BigInt(footerSize), compression, prefix: previous, snapshot });
    }
    if (pinned && accumulator.leafCount !== pinned.leafCount) mismatch("recordCount");
    const tail = await reader.read(footerSize - 4);
    await reader.end();
    const root = await accumulator.root();
    if (pinned && root.hash !== pinned.hash) mismatch("root");
    if (!sameBytes(tail, footer(root).subarray(4))) mismatch("footer");
    const archive: VerifiedArchive = Object.freeze({ schemaVersion: 1, archiveIntegrity: "matched", root, byteLength: total });
    return { archive, decodedByteLength: decoded, compression, snapshot };
  } finally {
    await reader.close();
  }
}

async function scan(source: ArchiveSource, expected: MerkleRoot, options: ArchiveOptions, stage?: ArchiveSink["stage"]): Promise<VerifiedArchive> {
  const pinned = pin(expected);
  return (await scanArchivePart(source, pinned, options, stage ? ({ frame }, index, limits) => stage(decodeHistoricalRecord(frame, limits), index) : undefined))
    .archive;
}

/** Verify every frame, the footer and EOF against a separately trusted root. */
export function verifyHistoricalArchive(source: ArchiveSource, expected: MerkleRoot, options: ArchiveOptions): Promise<VerifiedArchive> {
  return scan(source, expected, options);
}

/** Only materialize small archives. Nothing is returned until verification succeeds. */
export async function decodeHistoricalArchive(source: ArchiveSource, expected: MerkleRoot, options: ArchiveOptions) {
  const limits = resolveVerificationLimits(options.limits);
  const bytes = cap(options.maxArchiveBytes, "maxArchiveBytes");
  const decoded = options.maxDecodedArchiveBytes === undefined ? bytes : cap(options.maxDecodedArchiveBytes, "maxDecodedArchiveBytes");
  const count = cap(options.maxArchiveRecords, "maxArchiveRecords");
  const bounded = {
    ...options,
    limits,
    maxArchiveBytes: bytes < BigInt(limits.maxBatchBytes) ? bytes : BigInt(limits.maxBatchBytes),
    maxDecodedArchiveBytes: decoded < BigInt(limits.maxBatchBytes) ? decoded : BigInt(limits.maxBatchBytes),
    maxArchiveRecords: count < BigInt(limits.maxBatchRecords) ? count : BigInt(limits.maxBatchRecords),
  };
  const records: HistoricalRecord[] = [];
  const result = await scan(source, expected, bounded, (record) => {
    records.push(record);
  });
  return Object.freeze({ ...result, records: Object.freeze(records) });
}

/** Stage one decoded record at a time. A failed read or commit rolls back the sink. */
export async function reconstructHistoricalArchive(
  source: ArchiveSource,
  expected: MerkleRoot,
  options: ArchiveOptions,
  sink: ArchiveSink,
): Promise<VerifiedArchive> {
  const { abortSignal } = options;
  try {
    const result = await scan(source, expected, options, (record, index) => sink.stage(record, index));
    if (abortSignal?.aborted) throw new HistoryError("ABORTED", "Archive reconstruction cancelled");
    await sink.commit(result);
    return result;
  } catch (error) {
    try {
      await sink.rollback();
    } catch (rollback) {
      throw new AggregateError([error, rollback], "Archive reconstruction and rollback failed");
    }
    throw error;
  }
}
