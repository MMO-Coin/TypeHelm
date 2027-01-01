import { ascii, groupedHash, hashFields, hex, manifestBlock, manifestDomain, manifestHeader, manifestRange, sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import { isDigest } from "./frontier.js";
import { encodeRecordIdentity } from "./identity.js";
import { assertWithinLimit, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import {
  bindManifestPages,
  checkManifestKey,
  invalidManifest,
  limitsOf,
  readKey,
  validateManifest,
  type CoverageManifest,
  type ManifestBlock,
  type ResolvedCoverage,
} from "./manifest.js";
import { PageCache } from "./pageCache.js";
import { readDirectoryIndex } from "./manifestDirectory.js";
import type { DirectoryScratch } from "./directoryReader.js";
import {
  authenticate,
  checkBytes,
  encodeObject,
  pageDigest,
  pageDirectory,
  readObject,
  type DirectoryPath,
  type ManifestPageReader,
  type ManifestPageWriter,
} from "./pageDirectory.js";
import { findOffset } from "./positionResolver.js";
import { manifestSkeleton } from "./portableManifest.js";
import { resolveReconstructionLimits, type ReconstructionLimits } from "./reconstructionLimits.js";
import { reconstructionFields } from "./reconstructionTypes.js";
import type { CanonicalRecordId } from "./types.js";

interface PageOptions {
  readonly limits?: Partial<ReconstructionLimits>;
  readonly abortSignal?: { readonly aborted: boolean };
}
export interface ManifestPageWriteOptions extends PageOptions {
  readonly pageSize?: number;
  /** Supply a complete ordered stream for a count-only block, or leave its positions reserved. */
  readonly identities?: (block: ManifestBlock) => Iterable<CanonicalRecordId> | AsyncIterable<CanonicalRecordId> | undefined;
}
export interface ManifestPageReadOptions extends PageOptions {
  readonly scratch?: DirectoryScratch;
  readonly verificationLimits?: Partial<VerificationLimits>;
}
export interface ManifestIndex {
  readonly index: Uint8Array;
  readonly indexSha256: string;
  readonly manifestDigest: string;
  readonly pageCount: number;
}
export interface PagedManifest {
  readonly coverage: ResolvedCoverage;
  readonly manifestDigest: string;
  readonly pageCount: number;
  stats(): Readonly<{ activePages: number; loadingPages: number }>;
}

interface BlockPages {
  readonly block: ManifestBlock;
  readonly firstPage: number;
  readonly count: number;
  readonly start: bigint | null;
}

function pageWidth(size: unknown, limits: VerificationLimits) {
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) throw new HistoryError("INVALID_LIMIT", "Invalid manifest page size");
  assertWithinLimit("maxIntervals", size, limits);
  return size;
}

function check(signal: PageOptions["abortSignal"]) {
  if (signal?.aborted) throw new HistoryError("ABORTED", "Manifest page operation cancelled");
}

// Block boundaries never depend on page size. An unknown range ends the
// absolute position prefix but later identities still contribute to the digest.
function* layout(manifest: CoverageManifest) {
  let start: bigint | null = 0n;
  for (const range of manifest.ranges) {
    yield { range };
    if (range.status === "unknown" || range.status === "unavailable") start = null;
    if (!("blocks" in range)) continue;
    for (const block of range.blocks) {
      yield { block, start };
      if (start !== null) start += block.expectedRecords;
    }
  }
}

function group(block: ManifestBlock, start: bigint | null, firstPage: number, size: number): BlockPages {
  // The normalized v1 digest includes a JSON number for the identity list length.
  if (!block.expectedRecords || block.expectedRecords > BigInt(Number.MAX_SAFE_INTEGER)) invalidManifest("indexedCount");
  const count = Number((block.expectedRecords - 1n) / BigInt(size) + 1n);
  if (!Number.isSafeInteger(firstPage + count)) invalidManifest("pageCount");
  return { block, start, firstPage, count };
}

function pageHeader(manifestRef: string, scopeHash: string, info: BlockPages, page: number, size: number) {
  const { block, firstPage, start } = info;
  const offset = page * size;
  return {
    schemaVersion: 1,
    manifestRef,
    scopeHash,
    ordinal: firstPage + page,
    slot: String(block.slot),
    blockHash: block.blockHash,
    blockOffset: String(offset),
    firstPosition: start === null ? null : String(start + BigInt(offset)),
    count: Math.min(size, Number(block.expectedRecords) - offset),
  };
}

/** Write immutable content first. Publish the returned index and retain its pin independently only after success. */
export async function writePagedManifest(
  manifest: CoverageManifest,
  write: ManifestPageWriter,
  options: ManifestPageWriteOptions = {},
): Promise<ManifestIndex> {
  const limits = limitsOf(manifest);
  const { maxCatalogBytes, maxManifestPageBytes } = resolveReconstructionLimits(options.limits, limits);
  const { identities, abortSignal } = options;
  const size = pageWidth(options.pageSize ?? Math.min(512, limits.maxIntervals), limits);
  check(abortSignal);
  const skeleton = manifestSkeleton(manifest, maxCatalogBytes);
  const directory = pageDirectory((pin, bytes) => {
    check(abortSignal);
    return write(pin, bytes);
  }, maxManifestPageBytes);
  const scopeHash = await hashFields(["THMP/1/scope", manifest.scope]);
  const hash = groupedHash(manifestDomain, () => check(abortSignal));
  const indexedSlots: string[] = [];
  let pageCount = 0;
  await hash.push(manifestHeader(manifest));
  for (const entry of layout(manifest)) {
    check(abortSignal);
    if (entry.range) {
      await hash.push(manifestRange(entry.range));
      continue;
    }
    const { block, start } = entry;
    const source = block.identities ?? (block.expectedRecords ? identities?.(block) : undefined);
    await hash.push(manifestBlock(block, source !== undefined));
    if (source === undefined) continue;
    const info = group(block, start, pageCount, size);
    indexedSlots.push(String(block.slot));
    let prior: CanonicalRecordId | undefined;
    let keys: string[] = [];
    let bytes = 0;
    let seen = 0;
    for await (const value of source) {
      check(abortSignal);
      if (seen >= Number(block.expectedRecords)) invalidManifest("identities");
      const id = readKey(value, { limits, bytes: 0 });
      checkManifestKey(id, prior, manifest.scope, block, limits);
      prior = id;
      const raw = encodeRecordIdentity(id, limits);
      bytes += 2 * raw.length + 2 + (keys.length ? 1 : 0);
      checkBytes(bytes, maxManifestPageBytes);
      const key = hex(raw);
      keys.push(key);
      const pending = hash.push(key);
      if (pending) await pending;
      seen++;
      if (keys.length === size || seen === Number(block.expectedRecords)) {
        const header = pageHeader(manifest.manifestRef, scopeHash, info, pageCount - info.firstPage, size);
        await directory.append(encodeObject({ ...header, identities: keys }, maxManifestPageBytes));
        pageCount++;
        keys = [];
        bytes = 0;
      }
    }
    if (seen !== Number(block.expectedRecords)) invalidManifest("identities");
  }
  const directoryRoot = await directory.finish();
  const manifestDigest = await hash.finish();
  const metadata = JSON.stringify({ schemaVersion: 1, manifestDigest, indexedSlots, pageSize: size, pageCount, directoryRoot });
  const text = metadata.slice(0, -1) + ',"manifest":' + skeleton + "}";
  checkBytes(text.length, maxCatalogBytes, "maxCatalogBytes");
  const index = ascii(text);
  const indexSha256 = await sha256(index);
  check(abortSignal);
  return Object.freeze({ index, indexSha256, manifestDigest, pageCount });
}

function version(value: unknown) {
  if (value !== 1) throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported manifest page or index version");
}

/** Authenticate the index and stream every identity through the original grouped fingerprint before exposing coverage. */
export async function openPagedManifest(
  input: Uint8Array,
  indexSha256: string,
  read: ManifestPageReader,
  options: ManifestPageReadOptions = {},
): Promise<PagedManifest> {
  const limits = resolveVerificationLimits(options.verificationLimits);
  const caps = resolveReconstructionLimits(options.limits, limits);
  const { maxCatalogBytes, maxManifestPageBytes, maxActiveManifestPages } = caps;
  const { abortSignal, scratch } = options;
  check(abortSignal);
  const raw = await authenticate(input, indexSha256, maxCatalogBytes, limits.maxIntervals, "maxCatalogBytes");
  if (raw && typeof raw === "object" && "format" in raw && raw.format === "THMD") {
    const directory = await readDirectoryIndex(raw, read, { caps, limits, check: () => check(abortSignal) }, scratch);
    if (directory.pageCount > BigInt(Number.MAX_SAFE_INTEGER)) invalidManifest("pageCount");
    return Object.freeze({ ...directory, pageCount: Number(directory.pageCount) });
  }
  const index = reconstructionFields(raw, ["schemaVersion", "manifestDigest", "manifest", "indexedSlots", "pageSize", "pageCount", "directoryRoot"], "index");
  version(index.schemaVersion);
  const { manifestDigest, indexedSlots, pageCount, directoryRoot } = index;
  if (!isDigest(manifestDigest) || !Array.isArray(indexedSlots)) invalidManifest("index");
  if (typeof pageCount !== "number" || !Number.isSafeInteger(pageCount) || pageCount < 0 || (pageCount ? !isDigest(directoryRoot) : directoryRoot !== null))
    invalidManifest("pageCount");
  const size = pageWidth(index.pageSize, limits);
  const manifest = validateManifest(index.manifest, limits);
  if (JSON.stringify(index.manifest) !== manifestSkeleton(manifest, maxCatalogBytes)) invalidManifest("manifest");
  const scopeHash = await hashFields(["THMP/1/scope", manifest.scope]);
  const blocks = new Map<bigint, BlockPages>();
  let next = 0;
  for (const { block, start } of layout(manifest)) {
    if (!block) continue;
    if (block.identities) invalidManifest("inlineIdentities");
    if (indexedSlots[blocks.size] !== String(block.slot)) continue;
    const info = group(block, start, next, size);
    blocks.set(block.slot, info);
    next += info.count;
  }
  if (blocks.size !== indexedSlots.length || next !== pageCount) invalidManifest("directory");
  const cache = new PageCache<readonly CanonicalRecordId[]>(maxActiveManifestPages);
  const load: ManifestPageReader = (digest, cap) => {
    check(abortSignal);
    return read(digest, cap);
  };
  const page = (info: BlockPages, n: number, path?: DirectoryPath) => {
    check(abortSignal);
    const header = pageHeader(manifest.manifestRef, scopeHash, info, n, size);
    return cache.get(header.ordinal, async () => {
      if (!isDigest(directoryRoot)) invalidManifest("directoryRoot");
      const pin = await pageDigest(load, directoryRoot, pageCount, header.ordinal, maxManifestPageBytes, path);
      const object = await readObject(load, pin, maxManifestPageBytes, size);
      const row = reconstructionFields(object, [...Object.keys(header), "identities"], "page");
      version(row.schemaVersion);
      for (const [field, value] of Object.entries(header)) if (row[field] !== value) invalidManifest(field);
      const ids = row.identities;
      if (!Array.isArray(ids) || ids.length !== header.count) invalidManifest("identities");
      const budget = { limits, bytes: 0 };
      const keys = ids.map((value) => {
        if (typeof value !== "string") invalidManifest("identities");
        return readKey(value, budget);
      });
      check(abortSignal);
      return Object.freeze(keys);
    });
  };

  const hash = groupedHash(manifestDomain, () => check(abortSignal));
  const path: DirectoryPath = new Map();
  let largestKey = 0,
    largestIdentifier = 0;
  await hash.push(manifestHeader(manifest));
  for (const entry of layout(manifest)) {
    if (entry.range) {
      await hash.push(manifestRange(entry.range));
      continue;
    }
    const block = entry.block;
    const info = blocks.get(block.slot);
    await hash.push(manifestBlock(block, !!info));
    if (!info) continue;
    let prior: CanonicalRecordId | undefined;
    for (let i = 0; i < info.count; i++) {
      for (const id of await page(info, i, path)) {
        checkManifestKey(id, prior, manifest.scope, block, limits);
        prior = id;
        const key = encodeRecordIdentity(id, limits);
        largestKey = Math.max(largestKey, key.length);
        largestIdentifier = Math.max(largestIdentifier, id.transactionId.bytes.length);
        const pending = hash.push(hex(key));
        if (pending) await pending;
      }
    }
  }
  if ((await hash.finish()) !== manifestDigest) throw new HistoryError("ARCHIVE_INTEGRITY_MISMATCH", "Paged manifest fingerprint mismatch");
  check(abortSignal);
  // A sequential verifier usually needs the same page or its successor.
  // A hint only chooses the first probe. The page itself still proves membership.
  let hint = 0;
  const coverage = bindManifestPages(manifest, {
    digest: manifestDigest,
    largestKey,
    largestIdentifier,
    indexed: (slot) => blocks.has(slot),
    async offset(key) {
      const info = blocks.get(key.slot);
      if (!info) throw new HistoryError("MISSING_EVIDENCE", "Count-only block has no identity index");
      const first = hint >= info.firstPage && hint < info.firstPage + info.count ? hint - info.firstPage : 0;
      const offset = await findOffset(key, info.count, size, (n) => page(info, n), limits, first);
      hint = info.firstPage + Number((offset + 1n) / BigInt(size));
      return offset;
    },
    async identity(slot, offset) {
      const ids = await page(blocks.get(slot)!, Number(offset / BigInt(size)));
      return ids[Number(offset % BigInt(size))]!;
    },
  });
  return Object.freeze({ coverage, manifestDigest, pageCount, stats: () => cache.stats() });
}
