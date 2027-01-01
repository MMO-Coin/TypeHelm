import { footerSize, header, mismatch, pin } from "./archive.js";
import type { ArchiveCompression } from "./compression.js";
import { HistoryError } from "./errors.js";
import { capacity, isDigest, treeContext, type MerkleRoot } from "./frontier.js";
import { scopeOf } from "./manifest.js";
import { authenticate } from "./pageDirectory.js";
import { assertReconstructionLimit, resolveReconstructionLimits, type ReconstructionLimits } from "./reconstructionLimits.js";
import { invalidReconstruction as invalid, reconstructionFields as fields, type ReconstructionOptions } from "./reconstructionTypes.js";
import type { HistoricalScope } from "./types.js";

export type BundleManifest = Readonly<{
  kind: "inline" | "paged";
  path: string;
  sha256: string;
}>;

export interface ArchivePart {
  readonly path: string;
  readonly firstOrdinal: bigint;
  readonly endOrdinalExclusive: bigint;
  readonly firstPosition: bigint | null;
  readonly endPositionExclusive: bigint | null;
  readonly recordCount: bigint;
  readonly byteLength: bigint;
  readonly decodedByteLength: bigint;
  readonly compression: ArchiveCompression;
  /** The THMR v1 integrity digest in this part's THAR footer. */
  readonly digest: string;
}

export interface ArchiveCatalog {
  readonly schemaVersion: 1;
  readonly scope: HistoricalScope;
  readonly manifest: BundleManifest;
  readonly manifestDigest: string;
  readonly expectedRoot: MerkleRoot;
  readonly parts: readonly ArchivePart[];
}

export function manifestPath(kind: BundleManifest["kind"]) {
  if (kind === "inline") return "manifest.json";
  if (kind === "paged") return "indexes/index.json";
  return invalid("manifest.kind");
}
export function partPath(index: number) {
  return "archives/part-" + String(index + 1).padStart(6, "0") + ".thar";
}

function uint(value: unknown, field: string) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) >= capacity) invalid(field);
  return BigInt(value);
}

const partFields = [
  "path",
  "firstOrdinal",
  "endOrdinalExclusive",
  "firstPosition",
  "endPositionExclusive",
  "recordCount",
  "byteLength",
  "decodedByteLength",
  "compression",
  "digest",
];

export function parsePart(input: unknown, index: number, prior: ArchivePart | undefined | null, overhead: bigint): ArchivePart {
  const part = fields(input, partFields, "part");
  const { path, digest, compression } = part;
  if (path !== partPath(index)) invalid("part.path");
  if (!isDigest(digest)) invalid("part.digest");
  if (compression !== "none" && compression !== "prefix-rle") throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported archive part codec");
  const recordCount = uint(part.recordCount, "recordCount");
  const firstOrdinal = uint(part.firstOrdinal, "firstOrdinal");
  const endOrdinalExclusive = uint(part.endOrdinalExclusive, "endOrdinalExclusive");
  if ((prior !== null && firstOrdinal !== (prior?.endOrdinalExclusive ?? 0n)) || firstOrdinal + recordCount !== endOrdinalExclusive) invalid("ordinal");
  const firstPosition = part.firstPosition === null ? null : uint(part.firstPosition, "firstPosition");
  const endPositionExclusive = part.endPositionExclusive === null ? null : uint(part.endPositionExclusive, "endPositionExclusive");
  if (recordCount === 0n) {
    if (firstPosition !== null || endPositionExclusive !== null) invalid("position");
  } else if (
    firstPosition === null ||
    endPositionExclusive === null ||
    firstPosition < (prior?.endPositionExclusive ?? 0n) ||
    firstPosition + recordCount > endPositionExclusive
  )
    invalid("position");
  const byteLength = uint(part.byteLength, "byteLength");
  const decodedByteLength = uint(part.decodedByteLength, "decodedByteLength");
  if (!recordCount && (byteLength !== overhead || decodedByteLength !== overhead)) invalid("emptyPart");
  if (decodedByteLength < overhead + 5n * recordCount) invalid("decodedByteLength");
  if (
    compression === "none" ? byteLength !== decodedByteLength : byteLength < overhead + 13n * recordCount || byteLength > decodedByteLength + 8n * recordCount
  )
    invalid("byteLength");
  return Object.freeze({
    path,
    firstOrdinal,
    endOrdinalExclusive,
    firstPosition,
    endPositionExclusive,
    recordCount,
    byteLength,
    decodedByteLength,
    compression,
    digest,
  });
}

export async function catalogHeader(row: Record<string, unknown>) {
  const scope = scopeOf(row.scope);
  const { kind, path, sha256 } = fields(row.manifest, ["kind", "path", "sha256"], "manifest");
  if ((kind !== "inline" && kind !== "paged") || typeof path !== "string" || path !== manifestPath(kind) || !isDigest(sha256)) invalid("manifest");
  const manifest: BundleManifest = Object.freeze({ kind, path, sha256 } as const);
  const { manifestDigest } = row;
  if (!isDigest(manifestDigest)) invalid("manifestDigest");
  const root = fields(row.expectedRoot, ["schemaVersion", "algorithm", "treeId", "contextHash", "leafCount", "hash"], "expectedRoot");
  const expectedRoot = pin({ ...root, leafCount: uint(root.leafCount, "leafCount") } as MerkleRoot);
  const binding = await treeContext(expectedRoot.treeId, scope, manifestDigest);
  if (binding.contextHash !== expectedRoot.contextHash) mismatch("catalog.contextHash");
  const overhead = BigInt(header(binding.bytes, 0).length + footerSize);
  return { scope, manifest, manifestDigest, expectedRoot, overhead };
}

export async function parseCatalog(input: Uint8Array, catalogDigest: string, limits: ReconstructionLimits): Promise<ArchiveCatalog> {
  if (!isDigest(catalogDigest)) throw new HistoryError("MISSING_EVIDENCE", "Supply an independent catalog SHA-256");
  const raw = await authenticate(input, catalogDigest, limits.maxCatalogBytes, limits.maxArchiveParts, "maxCatalogBytes", invalid);
  const row = fields(raw, ["schemaVersion", "scope", "manifest", "manifestDigest", "expectedRoot", "parts"], "catalog");
  if (row.schemaVersion !== 1) throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported archive catalog version");
  const { scope, manifest, manifestDigest, expectedRoot, overhead } = await catalogHeader(row);
  if (!Array.isArray(row.parts) || !row.parts.length) invalid("parts");
  assertReconstructionLimit("maxArchiveParts", row.parts.length, limits);
  const parts: ArchivePart[] = [];
  const seen = new Set<string>();
  for (const input of row.parts) {
    const part = parsePart(input, parts.length, parts.at(-1), overhead);
    if (!part.recordCount && row.parts.length !== 1) invalid("emptyPart");
    if (seen.has(part.digest)) invalid("duplicatePart");
    seen.add(part.digest);
    parts.push(part);
  }
  if (parts.at(-1)!.endOrdinalExclusive !== expectedRoot.leafCount) mismatch("catalog.leafCount");
  if (parts.length === 1 && parts[0]!.digest !== expectedRoot.hash) mismatch("catalog.root");
  return Object.freeze({ schemaVersion: 1, scope, manifest, manifestDigest, expectedRoot, parts: Object.freeze(parts) });
}

/** Authenticate the exact portable JSON bytes before reading any referenced objects. */
export async function decodeArchiveCatalog(
  input: Uint8Array,
  catalogDigest: string,
  options: Pick<ReconstructionOptions, "limits" | "verificationLimits"> = {},
): Promise<ArchiveCatalog> {
  return parseCatalog(input, catalogDigest, resolveReconstructionLimits(options.limits, options.verificationLimits));
}
