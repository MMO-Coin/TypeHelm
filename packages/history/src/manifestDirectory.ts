import { blockSequence, descriptor, headerOf, rangeHeader, type BlockRow, type DirectoryManifest } from "./blockPages.js";
import { sha256 } from "./digest.js";
import { blockDirectory, blockReader, bound, branching, cancellation, pageReader, width, type DirectoryOptions } from "./directoryReader.js";
import { HistoryError } from "./errors.js";
import { isDigest } from "./frontier.js";
import { resolveVerificationLimits } from "./limits.js";
import {
  bindDirectory,
  invalidManifest as invalid,
  manifestObject as object,
  readKey,
  type ManifestBlock,
  type RecordPosition,
  type ResolvedCoverage,
} from "./manifest.js";
import { authenticate, checkBytes, encodeObject, type ManifestPageReader, type ManifestPageWriter } from "./pageDirectory.js";
import { findOffset } from "./positionResolver.js";
import { resolveReconstructionLimits } from "./reconstructionLimits.js";
import type { CanonicalRecordId } from "./types.js";

export interface DirectoryWriteOptions extends DirectoryOptions {
  readonly blockPageSize?: number;
  readonly pageSize?: number;
  readonly fanout?: number;
}
function settings(options: DirectoryOptions) {
  const limits = resolveVerificationLimits(options.verificationLimits);
  const caps = resolveReconstructionLimits(options.limits, limits);
  return { limits, caps, cap: caps.maxManifestPageBytes, check: cancellation(options.abortSignal) };
}
function missing(): never {
  throw new HistoryError("MISSING_EVIDENCE", "Position lacks an authenticated index");
}
function conflict(): never {
  throw new HistoryError("CONFLICTING_EVIDENCE", "Identity contradicts the directory");
}

/** Publish the small returned index last. The input can stream both blocks and identities. */
export async function writeManifestDirectory(input: DirectoryManifest, write: ManifestPageWriter, options: DirectoryWriteOptions = {}) {
  const { limits, caps, cap, check } = settings(options);
  check();
  const fanout = branching(options.fanout ?? 8);
  const blockPageSize = width(options.blockPageSize ?? Math.min(256, limits.maxIntervals), limits, "blockPageSize");
  const pageSize = width(options.pageSize ?? Math.min(128, limits.maxIntervals), limits, "pageSize");
  const header = headerOf(input, true);
  const state = blockSequence(header, limits, check, options.scratch);
  const output: ManifestPageWriter = (pin, bytes) => {
    check();
    return write(pin, bytes);
  };
  const directory = blockDirectory(output, cap, fanout);
  let rows: BlockRow[] = [],
    bytes = 0,
    offset = 0n;
  async function flush() {
    if (!rows.length) return;
    await directory.append(encodeObject({ offset, rows }, cap), state.next, state.prefix);
    offset++;
    rows = [];
    bytes = 0;
  }
  async function append(row: BlockRow) {
    bytes += encodeObject(row, cap).length + 1;
    checkBytes(bytes, cap);
    rows.push(row);
    if (rows.length === blockPageSize) await flush();
  }
  for await (const value of input.ranges) {
    const range = rangeHeader(value, true);
    if (range.startSlot !== state.next) invalid("ranges");
    if (!("blocks" in value)) {
      await state.begin(range, null, false);
      await append({ range, block: null, start: null, identityRoot: null });
      continue;
    }
    if (!value.blocks) invalid("blocks");
    for await (const item of value.blocks) {
      const block = descriptor(item, range.status === "verified-empty", true);
      const source = item.identities;
      const start = await state.begin(range, block, source !== undefined);
      let identityRoot: string | null = null;
      if (source !== undefined) {
        const identities = blockDirectory(output, cap, fanout);
        const key = state.identities(block);
        let seen = 0n,
          keys: string[] = [],
          length = 0;
        for await (const value of source) {
          if (seen >= block.expectedRecords) invalid("identities");
          const { key: text, transactionIndex } = await key(value);
          length += text.length + 3;
          checkBytes(length, cap);
          keys.push(text);
          seen++;
          if (keys.length === pageSize || seen === block.expectedRecords) {
            const blockOffset = seen - BigInt(keys.length);
            await identities.append(
              encodeObject({ slot: block.slot, blockOffset, firstPosition: start === null ? null : start + blockOffset, keys }, cap),
              seen,
              BigInt(transactionIndex) + 1n,
            );
            keys = [];
            length = 0;
          }
        }
        if (seen !== block.expectedRecords) invalid("identities");
        identityRoot = (await identities.finish()).root;
      }
      await append({ range, block, start, identityRoot });
    }
    if (state.next !== range.endSlotExclusive) invalid("blocks");
  }
  await flush();
  const { pageCount, root } = await directory.finish();
  const { digest: manifestDigest } = await state.finish();
  const index = encodeObject(
    { schemaVersion: 2, format: "THMD", header, fanout, blockPageSize, pageSize, pageCount, root, manifestDigest },
    caps.maxCatalogBytes,
    "maxCatalogBytes",
  );
  const indexSha256 = await sha256(index);
  check();
  return Object.freeze({ index, indexSha256, manifestDigest, pageCount });
}

export interface ManifestDirectory {
  readonly coverage: ResolvedCoverage;
  readonly manifestDigest: string;
  readonly pageCount: bigint;
  readonly resolvedPrefix: bigint;
  blockAt(slot: bigint): Promise<Readonly<BlockRow>>;
  stats(): Readonly<{ activePages: number; loadingPages: number }>;
}

export async function openManifestDirectory(
  input: Uint8Array,
  indexSha256: string,
  read: ManifestPageReader,
  options: DirectoryOptions = {},
): Promise<ManifestDirectory> {
  const { caps, limits, check } = settings(options);
  const { scratch } = options;
  check();
  const raw = await authenticate(input, indexSha256, caps.maxCatalogBytes, limits.maxIntervals, "maxCatalogBytes");
  return readDirectoryIndex(raw, read, { caps, limits, check }, scratch);
}
export async function readDirectoryIndex(
  raw: unknown,
  read: ManifestPageReader,
  { caps, limits, check }: Omit<ReturnType<typeof settings>, "cap">,
  scratch?: DirectoryOptions["scratch"],
): Promise<ManifestDirectory> {
  const index = object(raw, ["schemaVersion", "format", "header", "fanout", "blockPageSize", "pageSize", "pageCount", "root", "manifestDigest"]);
  if (index.schemaVersion !== 2 || index.format !== "THMD") throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported manifest directory");
  const header = headerOf(index.header);
  const fanout = branching(index.fanout),
    blockPageSize = width(index.blockPageSize, limits, "blockPageSize"),
    size = width(index.pageSize, limits, "pageSize");
  const count = bound(index.pageCount);
  if (!isDigest(index.root) || !isDigest(index.manifestDigest) || count > header.scope.endSlotExclusive - header.scope.startSlot) invalid("directory");
  const io = pageReader(read, caps, check);
  const directory = blockReader(io, index.root, count, fanout);
  const state = blockSequence(header, limits, check, scratch);
  const parsed = new WeakMap<object, readonly BlockRow[]>();
  async function rows(pin: string, offset: bigint) {
    const raw = await io.page(pin, blockPageSize);
    const data = object(raw, ["offset", "rows"]);
    if (
      data.offset !== String(offset) ||
      !Array.isArray(data.rows) ||
      !data.rows.length ||
      data.rows.length > blockPageSize ||
      (offset + 1n < count && data.rows.length !== blockPageSize)
    )
      invalid("blockPage");
    const prior = parsed.get(data.rows);
    if (prior) return prior;
    const rows = data.rows.map((value) => {
      const row = object(value, ["range", "block", "start", "identityRoot"]);
      const range = Object.freeze(rangeHeader(row.range));
      const block = row.block === null ? null : descriptor(row.block, range.status === "verified-empty");
      const start = row.start === null ? null : bound(row.start);
      const { identityRoot } = row;
      if (identityRoot !== null && !isDigest(identityRoot)) invalid("identityRoot");
      return Object.freeze({ range, block, start, identityRoot });
    });
    parsed.set(data.rows, rows);
    return rows;
  }
  function keys(row: BlockRow, block: ManifestBlock) {
    const pages = Number((block.expectedRecords - 1n) / BigInt(size) + 1n);
    // The two search bounds here are block offset and transaction index.
    // One transaction may span pages, so its anchor is only the first probe.
    const tree = blockReader(io, row.identityRoot!, BigInt(pages), fanout);
    async function load(n: number, pin?: string) {
      pin ??= (await tree.seek("ordinal", BigInt(n))).pin;
      const page = object(await io.page(pin, size), ["slot", "blockOffset", "firstPosition", "keys"]);
      const offset = BigInt(n) * BigInt(size);
      if (
        page.slot !== String(block.slot) ||
        page.blockOffset !== String(offset) ||
        page.firstPosition !== (row.start === null ? null : String(row.start + offset))
      )
        invalid("identityOffset");
      if (
        !Array.isArray(page.keys) ||
        page.keys.length !== Math.min(size, Number(block.expectedRecords - offset)) ||
        !page.keys.every((k) => typeof k === "string")
      )
        invalid("identities");
      return page.keys as string[];
    }
    return { pages, load, tree };
  }
  for await (const { pin, offset, anchor } of directory.scan()) {
    for (const row of await rows(pin, offset)) {
      const { range, block, identityRoot } = row;
      if ((await state.begin(range, block, identityRoot !== null)) !== row.start) invalid("position");
      if (block && identityRoot) {
        const key = state.identities(block);
        const { load, tree } = keys(row, block);
        for await (const leaf of tree.scan()) {
          const page = await load(Number(leaf.offset), leaf.pin);
          let last = -1;
          for (const text of page) {
            const checked = await key(text);
            if (checked.key !== text) invalid("identity");
            last = checked.transactionIndex;
          }
          if (leaf.anchor && (leaf.anchor[1] !== leaf.offset * BigInt(size) + BigInt(page.length) || leaf.anchor[2] !== BigInt(last) + 1n))
            invalid("identityAnchor");
        }
      }
    }
    if (anchor && (state.next !== anchor[1] || state.prefix !== anchor[2])) invalid("anchor");
  }
  const summary = await state.finish();
  if (summary.digest !== index.manifestDigest) throw new HistoryError("ARCHIVE_INTEGRITY_MISMATCH", "Manifest directory fingerprint mismatch");
  const { scope, manifestRef } = header;
  async function blockAt(slot: bigint) {
    if (typeof slot !== "bigint" || slot < scope.startSlot || slot >= scope.endSlotExclusive) throw new HistoryError("INVALID_RECORD", "Slot outside manifest");
    const { pin, offset } = await directory.seek("slot", slot);
    return (await rows(pin, offset)).find((r) => (r.block ? r.block.slot === slot : r.range.startSlot <= slot && slot < r.range.endSlotExclusive)) ?? missing();
  }
  async function byPosition(p: bigint) {
    if (p < 0n || p >= summary.prefix) missing();
    const { pin, offset } = await directory.seek("position", p);
    return (await rows(pin, offset)).find((r) => r.start !== null && r.block && r.start <= p && p < r.start + r.block.expectedRecords) ?? missing();
  }
  const coverage = bindDirectory(header, limits, summary.missing, {
    ...summary,
    async locate(p) {
      const row = await byPosition(p),
        startPosition = row.start!,
        block = row.block!;
      return {
        slot: block.slot,
        startPosition,
        endPositionExclusive: startPosition + block.expectedRecords,
        status: row.range.status === "missing" ? "missing" : "available",
        indexed: row.identityRoot !== null,
      };
    },
    async position(key: CanonicalRecordId): Promise<RecordPosition> {
      if (key.genesisHash !== scope.genesisHash) throw new HistoryError("NETWORK_MISMATCH", "Wrong record network");
      if (key.programId !== scope.programId || key.slot < scope.startSlot || key.slot >= scope.endSlotExclusive) conflict();
      const row = await blockAt(key.slot);
      if (row.range.status === "skipped" || row.range.status === "verified-empty" || (row.block && row.block.blockHash !== key.blockHash)) conflict();
      if (!row.identityRoot || row.start === null || !row.block) missing();
      const { load, pages, tree } = keys(row, row.block);
      const first = await tree.seek("transaction", BigInt(key.transactionIndex));
      const offset = await findOffset(
        key,
        pages,
        size,
        async (n) => (await load(n, BigInt(n) === first.offset ? first.pin : undefined)).map((text) => readKey(text, { limits, bytes: 0 })),
        limits,
        Number(first.offset),
      );
      return Object.freeze({ manifestRef, position: row.start + offset });
    },
    async at(p) {
      const row = await byPosition(p);
      if (!row.identityRoot) missing();
      const offset = p - row.start!;
      const page = await keys(row, row.block!).load(Number(offset / BigInt(size)));
      return readKey(page[Number(offset % BigInt(size))], { limits, bytes: 0 });
    },
  });
  return Object.freeze({ coverage, manifestDigest: summary.digest, pageCount: count, resolvedPrefix: summary.prefix, blockAt, stats: io.stats });
}
