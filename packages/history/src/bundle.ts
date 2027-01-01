import { cap, mismatch, scanArchivePart, type ArchiveOptions, type ArchiveSink } from "./archive.js";
import { manifestPath, parseCatalog, partPath, type ArchiveCatalog, type ArchivePart, type BundleManifest } from "./archiveCatalog.js";
import { byteView, decodeHistoricalRecord } from "./canonical.js";
import {
  catalogCount,
  catalogPart,
  catalogWriter,
  openCatalogDirectory,
  type BundleCatalog,
  type CatalogDirectory,
  type CatalogPageOptions,
} from "./catalogDirectory.js";
import type { DirectoryScratch } from "./directoryReader.js";
import type { ManifestPageWriter } from "./pageDirectory.js";
import { compressionSettings } from "./compression.js";
import { sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import { checkTreeId, Frontier, treeContext, type MerkleRoot } from "./frontier.js";
import { assertWithinLimit, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { resolveExpectedCoverage, type ResolvedCoverage } from "./manifest.js";
import { openPagedManifest } from "./manifestPages.js";
import { checkBytes, encodeObject } from "./pageDirectory.js";
import { computeManifestDigest, verifyManifestPin } from "./portableManifest.js";
import { assertReconstructionLimit, resolveReconstructionLimits, type ReconstructionLimits } from "./reconstructionLimits.js";
import { validateReconstructionOptions } from "./reconstructionOptions.js";
import { invalidReconstruction as invalid, type ReconstructionOptions, type ReconstructionSource } from "./reconstructionTypes.js";
import { checkOrder } from "./stream.js";
import type { CanonicalRecordId } from "./types.js";

export type ArchiveBundleSource = ReconstructionSource & {
  /** Only fixed metadata paths and content-addressed index objects. Enforce the cap before reading. */
  readFile(path: string, maxBytes: number): Uint8Array | null | Promise<Uint8Array | null>;
};
export type ArchiveBundleOptions = Pick<
  ArchiveOptions,
  "abortSignal" | "maxArchiveBytes" | "maxDecodedArchiveBytes" | "maxArchiveRecords" | "maxExpansionRatio"
> & { readonly scratch?: DirectoryScratch };
export interface CatalogOptions extends ArchiveBundleOptions, Pick<ReconstructionOptions, "limits" | "verificationLimits"> {
  readonly treeId: string;
  readonly manifestKind: BundleManifest["kind"];
  readonly partCount: number;
}
export interface VerifiedBundle {
  readonly schemaVersion: 1;
  readonly archiveIntegrity: "matched";
  readonly catalogDigest: string;
  readonly catalog: ArchiveCatalog;
  readonly root: MerkleRoot;
  readonly byteLength: bigint;
  readonly decodedByteLength: bigint;
}
/** Keep records private until the entire bundle, including the global root, has passed. */
export interface BundleSink extends Pick<ArchiveSink, "stage" | "rollback"> {
  commit(result: VerifiedBundle): void | Promise<void>;
}

function budget(options: ArchiveBundleOptions) {
  const { abortSignal, maxArchiveBytes, maxDecodedArchiveBytes, maxArchiveRecords, maxExpansionRatio } = options;
  const bytes = cap(maxArchiveBytes, "maxArchiveBytes");
  const decoded = cap(maxDecodedArchiveBytes === undefined ? maxArchiveBytes : maxDecodedArchiveBytes, "maxDecodedArchiveBytes");
  const records = cap(maxArchiveRecords, "maxArchiveRecords");
  const { ratio } = compressionSettings(undefined, maxExpansionRatio);
  const cancellation = abortSignal ? { abortSignal } : {};
  function check() {
    if (abortSignal?.aborted) throw new HistoryError("ABORTED", "Archive bundle operation cancelled");
  }
  function bound(actual: bigint, allowed: bigint, field: string) {
    if (actual > allowed) throw new HistoryError("LIMIT_EXCEEDED", "Bundle exceeds " + field, { field, actual });
  }
  function validate(parts: readonly ArchivePart[]) {
    let stored = 0n,
      expanded = 0n;
    for (const part of parts) {
      stored += part.byteLength;
      expanded += part.decodedByteLength;
      bound(stored, bytes, "maxArchiveBytes");
      bound(expanded, decoded, "maxDecodedArchiveBytes");
      bound(part.endOrdinalExclusive, records, "maxArchiveRecords");
    }
  }
  function validateDirectory(catalog: CatalogDirectory) {
    bound(catalog.byteLength, bytes, "maxArchiveBytes");
    bound(catalog.decodedByteLength, decoded, "maxDecodedArchiveBytes");
    bound(catalog.expectedRoot.leafCount, records, "maxArchiveRecords");
  }
  return { bytes, decoded, records, ratio, cancellation, check, validate, validateDirectory, ...(options.scratch ? { scratch: options.scratch } : {}) };
}

async function file(source: ArchiveBundleSource, path: string, maxBytes: number) {
  const data = await source.readFile(path, maxBytes);
  if (data == null) throw new HistoryError("MISSING_EVIDENCE", "Missing bundle metadata", { field: path });
  const view = byteView(data, "metadata");
  checkBytes(view.length, maxBytes, "metadata");
  return view;
}

interface Session {
  source: ArchiveBundleSource;
  treeId: string;
  partCount: number;
  limits: ReconstructionLimits;
  verificationLimits: VerificationLimits;
  host: ReturnType<typeof budget>;
}

async function loadManifest(session: Session, kind: BundleManifest["kind"], catalogBytes: number, staging: boolean, expected?: BundleManifest) {
  const { source, limits, verificationLimits, host } = session;
  host.check();
  const path = manifestPath(kind);
  // Reserve the catalog, resident index pages, decoder input/output and any
  // staged record before sizing the metadata file and the owned input chunk.
  const pageBytes = kind === "paged" ? BigInt(limits.maxActiveManifestPages) * BigInt(limits.maxManifestPageBytes) : 0n;
  const reserved = BigInt(catalogBytes) + pageBytes + BigInt(verificationLimits.maxRecordBytes) * (staging ? 3n : 2n);
  assertWithinLimit("maxInFlightBytes", reserved + 2n, verificationLimits);
  const free = verificationLimits.maxInFlightBytes - Number(reserved);
  const bytes = await file(source, path, kind === "inline" ? free - 1 : Math.min(free - 1, limits.maxCatalogBytes));
  const maxChunkBytes = free - bytes.length;
  const digest = expected?.sha256 ?? (await sha256(bytes));
  const manifest = Object.freeze({ kind, path, sha256: digest });
  host.check();
  if (kind === "paged") {
    const paged = await openPagedManifest(bytes, digest, (hash, max) => source.readFile("indexes/" + hash + ".json", max), {
      ...(host.scratch ? { scratch: host.scratch } : {}),
      limits,
      verificationLimits,
      ...host.cancellation,
    });
    return { manifest, coverage: paged.coverage, manifestDigest: paged.manifestDigest, maxChunkBytes };
  }
  const snapshot = await verifyManifestPin(bytes, digest, verificationLimits);
  return { manifest, coverage: resolveExpectedCoverage(snapshot, () => true), manifestDigest: await computeManifestDigest(snapshot), maxChunkBytes };
}

// Each THAR starts its own tree at zero. Reuse the checked frame digest and
// position, but append with the global ordinal rather than folding part roots.
async function scanParts(
  session: Session,
  indexData: { coverage: ResolvedCoverage; manifestDigest: string; maxChunkBytes: number },
  expected?: BundleCatalog,
  sink?: Pick<BundleSink, "stage">,
  writer?: ReturnType<typeof catalogWriter>,
) {
  const { source, treeId, partCount: count, limits, verificationLimits, host } = session;
  const { coverage, manifestDigest, maxChunkBytes } = indexData;
  const binding = await treeContext(treeId, coverage.scope, manifestDigest);
  const global = new Frontier();
  let previous: CanonicalRecordId | undefined;
  let byteLength = 0n,
    decodedByteLength = 0n,
    metadata = 0;
  const parts: ArchivePart[] = [];
  for (let index = 0; index < count; index++) {
    host.check();
    const declared = expected ? await catalogPart(expected, index) : undefined;
    host.check();
    const firstOrdinal = global.leafCount;
    let firstPosition: bigint | null = null,
      endPositionExclusive: bigint | null = null;
    const pinned = declared && expected ? { ...expected.expectedRoot, leafCount: declared.recordCount, hash: declared.digest } : null;
    const options: ArchiveOptions = {
      treeId,
      coverage,
      scope: coverage.scope,
      limits: verificationLimits,
      ...host.cancellation,
      maxArchiveBytes: declared?.byteLength ?? host.bytes - byteLength,
      maxDecodedArchiveBytes: declared?.decodedByteLength ?? host.decoded - decodedByteLength,
      maxArchiveRecords: declared?.recordCount ?? host.records - firstOrdinal,
      maxExpansionRatio: host.ratio,
      ...(declared ? { compression: declared.compression } : {}),
    };
    const input = source.seekable ? await source.openPart(index, 0n, host.cancellation) : await source.openPart(index, host.cancellation);
    if (input == null) throw new HistoryError("MISSING_EVIDENCE", "Missing archive part", { field: partPath(index) });
    const result = await scanArchivePart(
      input,
      pinned,
      options,
      async ({ frame, digest, identity, position }, local) => {
        if (position === undefined) invalid("position");
        if (local === 0n && previous) checkOrder(previous, identity, verificationLimits);
        previous = identity;
        firstPosition ??= position;
        endPositionExclusive = position + 1n;
        if (
          declared &&
          ((local === 0n && position !== declared.firstPosition) || declared.endPositionExclusive === null || position >= declared.endPositionExclusive)
        )
          mismatch("part.position");
        const ordinal = global.leafCount;
        await global.append(digest, position);
        host.check();
        if (sink) await sink.stage(decodeHistoricalRecord(frame, verificationLimits), ordinal);
      },
      maxChunkBytes,
    );
    const { archive, compression } = result;
    const part: ArchivePart = Object.freeze({
      path: partPath(index),
      firstOrdinal,
      endOrdinalExclusive: global.leafCount,
      firstPosition,
      endPositionExclusive,
      recordCount: archive.root.leafCount,
      byteLength: archive.byteLength,
      decodedByteLength: result.decodedByteLength,
      compression,
      digest: archive.root.hash,
    });
    if (declared) {
      if (declared.byteLength !== part.byteLength || declared.decodedByteLength !== part.decodedByteLength) mismatch("part.length");
      if (declared.firstPosition !== part.firstPosition || declared.endPositionExclusive !== part.endPositionExclusive) mismatch("part.position");
    } else {
      if (!part.recordCount && count > 1) invalid("emptyPart");
      if (writer) await writer.append(part);
      else {
        metadata += encodeObject(part, limits.maxCatalogBytes, "maxCatalogBytes").length;
        assertReconstructionLimit("maxCatalogBytes", metadata, limits);
        parts.push(part);
      }
    }
    byteLength += part.byteLength;
    decodedByteLength += part.decodedByteLength;
  }
  const root = (await global.finish(binding)).snapshot.root;
  host.check();
  if (expected && (root.hash !== expected.expectedRoot.hash || root.leafCount !== expected.expectedRoot.leafCount)) mismatch("globalRoot");
  return { root, byteLength, decodedByteLength, parts };
}

function producer(source: ArchiveBundleSource, options: CatalogOptions) {
  const { treeId, manifestKind, partCount } = options;
  checkTreeId(treeId);
  const verificationLimits = resolveVerificationLimits(options.verificationLimits);
  const limits = resolveReconstructionLimits(options.limits, verificationLimits);
  if (!Number.isSafeInteger(partCount) || partCount < 1) invalid("partCount");
  assertReconstructionLimit("maxArchiveParts", partCount, limits);
  const host = budget(options);
  return { source, treeId, partCount, limits, verificationLimits, host, manifestKind };
}

/** Index an existing directory of complete archives. The producer cannot establish the reader's trust. */
export async function createArchiveCatalog(source: ArchiveBundleSource, options: CatalogOptions) {
  const session = producer(source, options);
  const { manifestKind, limits, host } = session;
  const index = await loadManifest(session, manifestKind, limits.maxCatalogBytes, false);
  const { manifest, manifestDigest, coverage } = index;
  const { root, parts } = await scanParts(session, index);
  const catalog: ArchiveCatalog = Object.freeze({
    schemaVersion: 1,
    scope: coverage.scope,
    manifest,
    manifestDigest,
    expectedRoot: root,
    parts: Object.freeze(parts),
  });
  const bytes = encodeObject(catalog, limits.maxCatalogBytes, "maxCatalogBytes");
  const catalogDigest = await sha256(bytes);
  host.check();
  return Object.freeze({ catalog, bytes, catalogDigest });
}

/** Store immutable catalog pages alongside manifest objects under indexes/<sha256>.json. */
export async function createCatalogDirectory(source: ArchiveBundleSource, options: CatalogOptions & CatalogPageOptions, write: ManifestPageWriter) {
  const session = producer(source, options);
  const { manifestKind, limits } = session;
  const writer = catalogWriter(write, options);
  const index = await loadManifest(session, manifestKind, limits.maxCatalogBytes + limits.maxManifestPageBytes, false);
  const { root } = await scanParts(session, index, undefined, undefined, writer);
  return writer.finish({ scope: index.coverage.scope, manifest: index.manifest, manifestDigest: index.manifestDigest, expectedRoot: root });
}

export async function openBundle(source: ArchiveBundleSource, options: ReconstructionOptions, read: ArchiveBundleOptions, staging: boolean, directory = false) {
  const host = budget(read);
  host.check();
  const { limits, verificationLimits, expectedRoot, catalogDigest, manifestDigest } = await validateReconstructionOptions(options);
  if (!catalogDigest || !manifestDigest) throw new HistoryError("MISSING_EVIDENCE", "Bundle verification requires independent catalog and manifest pins");
  host.check();
  const bytes = await file(source, "catalog.json", limits.maxCatalogBytes);
  const catalogBytes = bytes.length;
  const catalog = directory
    ? await openCatalogDirectory(bytes, catalogDigest, (pin, cap) => source.readFile("indexes/" + pin + ".json", cap), {
        limits: { ...limits, maxActiveManifestPages: 1 },
        verificationLimits,
        ...host.cancellation,
        ...(host.scratch ? { scratch: host.scratch } : {}),
      })
    : await parseCatalog(bytes, catalogDigest, limits);
  const target = catalog.expectedRoot;
  if (
    catalog.manifestDigest !== manifestDigest ||
    target.contextHash !== expectedRoot.contextHash ||
    target.treeId !== expectedRoot.treeId ||
    target.hash !== expectedRoot.hash ||
    target.leafCount !== expectedRoot.leafCount
  )
    mismatch("catalog.binding");
  if (catalog.schemaVersion === 1) host.validate(catalog.parts);
  else host.validateDirectory(catalog);
  const session = { source, treeId: target.treeId, partCount: catalogCount(catalog), limits, verificationLimits, host };
  const index = await loadManifest(session, catalog.manifest.kind, catalogBytes + (directory ? limits.maxManifestPageBytes : 0), staging, catalog.manifest);
  if (index.manifestDigest !== manifestDigest) mismatch("manifestDigest");
  return { session, index, catalog, catalogDigest };
}

async function readBundle(source: ArchiveBundleSource, options: ReconstructionOptions, read: ArchiveBundleOptions, sink?: BundleSink): Promise<VerifiedBundle> {
  const { session, index, catalog, catalogDigest } = await openBundle(source, options, read, !!sink);
  if (catalog.schemaVersion !== 1) invalid("catalog");
  const { root, byteLength, decodedByteLength } = await scanParts(session, index, catalog, sink);
  return Object.freeze({ schemaVersion: 1, archiveIntegrity: "matched", catalogDigest, catalog, root, byteLength, decodedByteLength });
}

export async function verifyDirectoryBundle(source: ArchiveBundleSource, options: ReconstructionOptions, read: ArchiveBundleOptions = {}) {
  const { session, index, catalog, catalogDigest } = await openBundle(source, options, read, false, true);
  if (catalog.schemaVersion !== 2) invalid("catalog");
  const { root, byteLength, decodedByteLength } = await scanParts(session, index, catalog);
  return Object.freeze({ schemaVersion: 2 as const, archiveIntegrity: "matched" as const, catalogDigest, catalog, root, byteLength, decodedByteLength });
}

export function verifyArchiveBundle(source: ArchiveBundleSource, options: ReconstructionOptions, read: ArchiveBundleOptions = {}) {
  return readBundle(source, options, read);
}

export async function reconstructArchiveBundle(source: ArchiveBundleSource, options: ReconstructionOptions, sink: BundleSink, read: ArchiveBundleOptions = {}) {
  try {
    const result = await readBundle(source, options, read, sink);
    if (read.abortSignal?.aborted) throw new HistoryError("ABORTED", "Archive bundle operation cancelled");
    await sink.commit(result);
    return result;
  } catch (error) {
    try {
      await sink.rollback();
    } catch (rollback) {
      throw new AggregateError([error, rollback], "Bundle reconstruction and rollback failed");
    }
    throw error;
  }
}
