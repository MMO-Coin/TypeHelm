import { mismatch } from "./archive.js";
import { catalogHeader, parsePart, type ArchiveCatalog, type ArchivePart } from "./archiveCatalog.js";
import { sha256 } from "./digest.js";
import { branching, cancellation, pageReader, uniqueKeys, width, type DirectoryOptions } from "./directoryReader.js";
import { HistoryError } from "./errors.js";
import { isDigest } from "./frontier.js";
import { resolveVerificationLimits } from "./limits.js";
import {
  authenticate,
  checkBytes,
  encodeObject,
  pageDigest,
  pageDirectory,
  type DirectoryPath,
  type ManifestPageReader,
  type ManifestPageWriter,
} from "./pageDirectory.js";
import { assertReconstructionLimit, resolveReconstructionLimits } from "./reconstructionLimits.js";
import { invalidReconstruction as invalid, reconstructionFields as fields } from "./reconstructionTypes.js";

type Header = Omit<ArchiveCatalog, "schemaVersion" | "parts">;
export interface CatalogDirectory extends Header {
  readonly schemaVersion: 2;
  readonly partCount: number;
  readonly byteLength: bigint;
  readonly decodedByteLength: bigint;
  part(index: number): Promise<ArchivePart>;
  stats(): Readonly<{ activePages: number; loadingPages: number }>;
}

export interface CatalogPageOptions extends DirectoryOptions {
  readonly fanout?: number;
  readonly pageSize?: number;
}
export function catalogWriter(write: ManifestPageWriter, options: CatalogPageOptions) {
  const host = resolveVerificationLimits(options.verificationLimits);
  const limits = resolveReconstructionLimits(options.limits, host);
  const cap = limits.maxManifestPageBytes;
  const fanout = branching(options.fanout ?? 8);
  const pageSize = width(options.pageSize ?? Math.min(128, host.maxIntervals), host, "pageSize");
  const check = cancellation(options.abortSignal);
  const directory = pageDirectory(
    (pin, bytes) => {
      check();
      return write(pin, bytes);
    },
    cap,
    fanout,
  );
  let parts: ArchivePart[] = [],
    partCount = 0,
    length = 0;
  async function flush() {
    if (!parts.length) return;
    await directory.append(encodeObject({ offset: partCount - parts.length, parts }, cap));
    parts = [];
    length = 0;
  }
  return {
    async append(part: ArchivePart) {
      check();
      assertReconstructionLimit("maxArchiveParts", ++partCount, limits);
      length += encodeObject(part, cap).length + 1;
      checkBytes(length, cap);
      parts.push(part);
      if (parts.length === pageSize) await flush();
    },
    async finish(header: Header) {
      await flush();
      const root = await directory.finish();
      if (!root) invalid("parts");
      const catalog = Object.freeze({ schemaVersion: 2 as const, format: "THCD" as const, ...header, partCount, pageSize, fanout, root });
      const bytes = encodeObject(catalog, limits.maxCatalogBytes, "maxCatalogBytes");
      const catalogDigest = await sha256(bytes);
      check();
      return Object.freeze({ catalog, bytes, catalogDigest });
    },
  };
}

/** Authenticate the whole ordered catalog before exposing indexed reads.
 * Each later cache miss checks the path from the same independent pin. */
export async function openCatalogDirectory(
  input: Uint8Array,
  digest: string,
  read: ManifestPageReader,
  options: DirectoryOptions = {},
): Promise<CatalogDirectory> {
  const host = resolveVerificationLimits(options.verificationLimits);
  const caps = resolveReconstructionLimits(options.limits, host);
  const check = cancellation(options.abortSignal);
  const { scratch } = options;
  check();
  if (!isDigest(digest)) throw new HistoryError("MISSING_EVIDENCE", "Expected an independent catalog digest");
  const raw = await authenticate(input, digest, caps.maxCatalogBytes, caps.maxArchiveParts, "maxCatalogBytes", invalid);
  const row = fields(
    raw,
    ["schemaVersion", "format", "scope", "manifest", "manifestDigest", "expectedRoot", "partCount", "pageSize", "fanout", "root"],
    "catalog",
  );
  if (row.schemaVersion !== 2 || row.format !== "THCD") throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported catalog directory");
  const { partCount, root } = row;
  if (typeof partCount !== "number" || !Number.isSafeInteger(partCount) || partCount < 1 || !isDigest(root)) invalid("parts");
  assertReconstructionLimit("maxArchiveParts", partCount, caps);
  const size = width(row.pageSize, host, "pageSize"),
    fanout = branching(row.fanout);
  const { overhead, ...header } = await catalogHeader(row);
  const pages = Math.ceil(partCount / size);
  const io = pageReader(read, caps, check);
  const page = async (n: number, path?: DirectoryPath) => {
    const pin = await pageDigest(io.load, root, pages, n, caps.maxManifestPageBytes, path, fanout, io.page);
    const data = fields(await io.page(pin, size), ["offset", "parts"], "page");
    if (data.offset !== n * size || !Array.isArray(data.parts) || data.parts.length !== Math.min(size, partCount - n * size)) invalid("partOffset");
    return data.parts;
  };
  const seen = uniqueKeys("part", host, scratch);
  const path: DirectoryPath = new Map();
  let prior: ArchivePart | undefined,
    byteLength = 0n,
    decodedByteLength = 0n,
    index = 0;
  for (let n = 0; n < pages; n++) {
    for (const value of await page(n, path)) {
      check();
      const part = parsePart(value, index++, prior, overhead);
      if (!part.recordCount && partCount !== 1) invalid("emptyPart");
      if ((await seen(part.digest)) !== true) invalid("duplicatePart");
      byteLength += part.byteLength;
      decodedByteLength += part.decodedByteLength;
      prior = part;
    }
  }
  if (prior?.endOrdinalExclusive !== header.expectedRoot.leafCount) mismatch("catalog.leafCount");
  if (partCount === 1 && prior.digest !== header.expectedRoot.hash) mismatch("catalog.root");
  check();
  return Object.freeze({
    ...header,
    schemaVersion: 2 as const,
    partCount,
    byteLength,
    decodedByteLength,
    stats: io.stats,
    async part(i: number) {
      if (!Number.isSafeInteger(i) || i < 0 || i >= partCount) invalid("partIndex");
      return parsePart((await page(Math.floor(i / size)))[i % size], i, null, overhead);
    },
  });
}

export type BundleCatalog = ArchiveCatalog | CatalogDirectory;
export function catalogPart(catalog: BundleCatalog, index: number) {
  return catalog.schemaVersion === 1 ? catalog.parts[index] : catalog.part(index);
}
export function catalogCount(catalog: BundleCatalog) {
  return catalog.schemaVersion === 1 ? catalog.parts.length : catalog.partCount;
}
