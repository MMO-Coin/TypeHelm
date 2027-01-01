import { decodeRecordIdentity } from "./canonical.js";
import { HistoryError } from "./errors.js";
import { compareRecordIdentity, createRecordIdentity, encodeRecordIdentity, equalTransactionId, isHash32, validateRecordIdentity } from "./identity.js";
import { assertWithinLimit, defaultVerificationLimits, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import type { CanonicalRecordId, CoverageExpectation, HistoricalScope, HistoricalAvailability } from "./types.js";

export interface ManifestBlock {
  readonly slot: bigint;
  readonly blockHash: string;
  readonly parentSlot: bigint | null;
  readonly previousBlockhash: string | null;
  readonly expectedRecords: bigint;
  /** The complete ordered list for this block, or no list at all. */
  readonly identities?: readonly CanonicalRecordId[];
}

export type ManifestRange = Readonly<{ startSlot: bigint; endSlotExclusive: bigint }> &
  (
    | { readonly status: "unknown" | "unavailable" }
    | { readonly status: "skipped"; readonly evidenceRef: string }
    | {
        readonly status: "available" | "missing" | "verified-empty";
        readonly evidenceRef: string;
        readonly blocks: readonly ManifestBlock[];
      }
  );

export interface CoverageManifest {
  readonly schemaVersion: 1;
  readonly manifestRef: string;
  readonly previousManifestRef?: string;
  readonly scope: HistoricalScope;
  readonly ranges: readonly ManifestRange[];
  /** Null if any slot has unresolved cardinality. */
  readonly expectedRecords: bigint | null;
}

export interface PositionRange {
  readonly slot: bigint;
  readonly status: "available" | "missing";
  readonly startPosition: bigint;
  readonly endPositionExclusive: bigint;
}

export type ResolvedCoverage = CoverageExpectation & {
  readonly trusted: boolean;
  /** Count of explicitly missing records. Unknown ranges can conceal additional gaps. */
  readonly missingRecords: bigint | null;
  /** Inline position ranges in the contiguous prefix. Sharded directories
   * leave this empty and expose asynchronous lookup through reconstruction. */
  readonly positions: readonly PositionRange[];
};

const slotLimit = 1n << 64n;
// THID v1 allows a u16 identifier length and up to 486 other bytes.
const maxIdentityBytes = 0xffff + 486;
const manifests = new WeakMap<CoverageManifest, VerificationLimits>();
// Only authenticated, fully checked pages can install this internal binding.
// The base package never imports the optional page reader.
export interface PageBinding {
  readonly digest: string;
  readonly largestKey: number;
  readonly largestIdentifier: number;
  indexed(slot: bigint): boolean;
  offset(identity: CanonicalRecordId): Promise<bigint>;
  identity(slot: bigint, offset: bigint): Promise<CanonicalRecordId>;
}
export interface DirectoryBinding extends Pick<PageBinding, "digest" | "largestKey" | "largestIdentifier"> {
  readonly known: bigint;
  readonly slots: Readonly<Record<HistoricalAvailability, bigint>>;
  locate(position: bigint): Promise<PositionRange & { readonly indexed: boolean }>;
  position(key: CanonicalRecordId): Promise<RecordPosition>;
  at(position: bigint): Promise<CanonicalRecordId>;
}
type Index = {
  manifest: CoverageManifest;
  limits: VerificationLimits;
  blocks: Map<bigint, { block: ManifestBlock; start: bigint }>;
  pages?: PageBinding | DirectoryBinding;
};
const indexes = new WeakMap<ResolvedCoverage, Index>();

export function bindManifestPages(manifest: CoverageManifest, pages: PageBinding) {
  const coverage = resolveExpectedCoverage(manifest, () => true);
  indexes.get(coverage)!.pages = pages;
  return coverage;
}

export function pageBinding(coverage: ResolvedCoverage) {
  return indexes.get(coverage)?.pages;
}

export function directoryBinding(coverage: ResolvedCoverage) {
  const binding = pageBinding(coverage);
  return binding && "locate" in binding ? binding : undefined;
}

// Only the authenticated directory reader installs a header. No inline
// ranges or position arrays are materialized for this representation.
export function bindDirectory(
  header: Omit<CoverageManifest, "ranges">,
  limits: VerificationLimits,
  missingRecords: bigint,
  pages: DirectoryBinding,
): ResolvedCoverage {
  const manifest = Object.freeze({ ...header, ranges: Object.freeze([]) });
  manifests.set(manifest, limits);
  const coverage = Object.freeze({ ...resolveExpectedCoverage(manifest, () => true), missingRecords });
  indexes.set(coverage, { manifest, limits, blocks: new Map(), pages });
  return coverage;
}

export function acceptedManifest(coverage: ResolvedCoverage): CoverageManifest {
  return indexes.get(coverage)?.manifest ?? missing("manifest");
}

/** A count-only reservation cannot have a retrieved coverage entry. */
export function indexedPosition(coverage: ResolvedCoverage, position: bigint) {
  let low = 0,
    high = coverage.positions.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (coverage.positions[mid]!.endPositionExclusive <= position) low = mid + 1;
    else high = mid;
  }
  const range = coverage.positions[low];
  const index = indexes.get(coverage);
  return range && (index?.blocks.get(range.slot)?.block.identities || (index?.pages && "indexed" in index.pages && index.pages.indexed(range.slot)))
    ? range
    : undefined;
}

// Give a live tracker its own identity without copying the manifest index.
export function coverageView(coverage: ResolvedCoverage, serial = false) {
  const index = indexes.get(coverage) ?? missing("manifest");
  const view = Object.freeze({ ...coverage });
  // A coordinator shares the host's concurrency budget across workers.
  // Nested record verification must not multiply the worker count.
  const limits = serial ? Object.freeze({ ...index.limits, maxConcurrency: 1 }) : index.limits;
  indexes.set(view, serial ? { ...index, limits } : index);
  return { view, limits };
}

function invalid(field: string): never {
  throw new HistoryError("INVALID_MANIFEST", "Invalid coverage manifest field: " + field, { field });
}
export { invalid as invalidManifest };

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid("object");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid("object");
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !keys.includes(key)) invalid("fields");
    const entry = Object.getOwnPropertyDescriptor(value, key);
    if (!entry || !("value" in entry)) invalid(key);
    result[key] = entry.value;
  }
  return result;
}

function list(value: unknown, field: string, limits: VerificationLimits): unknown[] {
  if (!Array.isArray(value) || !value.length) invalid(field);
  assertWithinLimit("maxIntervals", value.length, limits);
  return value;
}

function item(list: unknown[], index: number): unknown {
  const entry = Object.getOwnPropertyDescriptor(list, index);
  if (!entry || !("value" in entry)) invalid("array");
  return entry.value;
}

function integer(value: unknown, field: string, max = slotLimit - 1n): bigint {
  if (typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value)) value = BigInt(value);
  if (typeof value !== "bigint" || value < 0n || value > max) invalid(field);
  return value;
}

function reference(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[!-~]{1,256}$/.test(value)) invalid(field);
  return value;
}

function version(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 0xffff_ffff) invalid(field);
  if (field !== "filterVersion" && value !== 1) {
    throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported manifest " + field, { field, version: value });
  }
  return value;
}

export function scopeOf(input: unknown): HistoricalScope {
  const scope = object(input, ["genesisHash", "programId", "commitment", "filterVersion", "orderingVersion", "startSlot", "endSlotExclusive"]);
  if (!isHash32(scope.genesisHash)) invalid("genesisHash");
  if (!isHash32(scope.programId)) invalid("programId");
  if (scope.commitment !== "finalized") invalid("commitment");
  const startSlot = integer(scope.startSlot, "startSlot");
  const endSlotExclusive = integer(scope.endSlotExclusive, "endSlotExclusive", slotLimit);
  if (endSlotExclusive <= startSlot) invalid("endSlotExclusive");
  return Object.freeze({
    genesisHash: scope.genesisHash,
    programId: scope.programId,
    commitment: scope.commitment,
    startSlot,
    endSlotExclusive,
    filterVersion: version(scope.filterVersion, "filterVersion"),
    orderingVersion: version(scope.orderingVersion, "orderingVersion"),
  });
}

interface Budget {
  limits: VerificationLimits;
  blocks: number;
  identities: number;
  bytes: number;
}

export function readKey(value: unknown, budget: Pick<Budget, "limits" | "bytes">): CanonicalRecordId {
  const { limits } = budget;
  if (typeof value === "string") {
    const size = value.length / 2;
    assertWithinLimit("maxRecordBytes", Math.ceil(size), limits);
    if (!value.length || size > maxIdentityBytes || !Number.isInteger(size) || !/^[0-9a-f]+$/.test(value)) invalid("identities");
    budget.bytes += size;
    assertWithinLimit("maxInFlightBytes", budget.bytes, limits);
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
    return decodeRecordIdentity(bytes, limits);
  }
  validateRecordIdentity(value, limits);
  const id = createRecordIdentity(value, limits);
  budget.bytes += encodeRecordIdentity(id, limits).length;
  assertWithinLimit("maxInFlightBytes", budget.bytes, limits);
  return id;
}

export function checkManifestKey(
  id: CanonicalRecordId,
  prior: CanonicalRecordId | undefined,
  scope: HistoricalScope,
  block: ManifestBlock,
  limits: VerificationLimits,
) {
  if (id.genesisHash !== scope.genesisHash || id.programId !== scope.programId || id.slot !== block.slot || id.blockHash !== block.blockHash)
    invalid("identities");
  if (prior && compareRecordIdentity(prior, id, limits) >= 0) invalid("identities");
  if (prior?.transactionIndex === id.transactionIndex && !equalTransactionId(prior.transactionId, id.transactionId, limits)) invalid("transactionId");
}

export { object as manifestObject, reference as manifestReference, integer as manifestInteger, version as manifestVersion };

export function blockDescriptor(row: Record<string, unknown>, slot: bigint, empty: boolean): ManifestBlock {
  if (integer(row.slot, "slot") !== slot) invalid("slot");
  const { blockHash, previousBlockhash } = row;
  if (!isHash32(blockHash)) invalid("blockHash");
  const parentSlot = row.parentSlot === null ? null : integer(row.parentSlot, "parentSlot");
  if (parentSlot === null ? slot !== 0n : parentSlot >= slot) invalid("parentSlot");
  if (previousBlockhash !== null && !isHash32(previousBlockhash)) invalid("previousBlockhash");
  if ((previousBlockhash === null) !== (parentSlot === null) || previousBlockhash === blockHash) invalid("previousBlockhash");
  const expectedRecords = integer(row.expectedRecords, "expectedRecords");
  if (empty !== (expectedRecords === 0n)) invalid("expectedRecords");
  return Object.freeze({ slot, blockHash, parentSlot, previousBlockhash, expectedRecords });
}

function readBlock(input: unknown, scope: HistoricalScope, slot: bigint, empty: boolean, budget: Budget): ManifestBlock {
  const row = object(input, ["slot", "blockHash", "parentSlot", "previousBlockhash", "expectedRecords", "identities"]);
  const block = blockDescriptor(row, slot, empty);
  if (!("identities" in row)) return block;

  const keys = list(row.identities, "identities", budget.limits);
  if (block.expectedRecords !== BigInt(keys.length)) invalid("identities");
  budget.identities += keys.length;
  assertWithinLimit("maxIntervals", budget.identities, budget.limits);
  const identities: CanonicalRecordId[] = [];
  for (let i = 0; i < keys.length; i++) {
    const id = readKey(item(keys, i), budget);
    checkManifestKey(id, identities[i - 1], scope, block, budget.limits);
    identities.push(id);
  }
  return Object.freeze({ ...block, identities: Object.freeze(identities) });
}

/** Validate and snapshot claims. Trust is supplied separately by the host. */
export function validateManifest(input: unknown, limits: VerificationLimits = defaultVerificationLimits): CoverageManifest {
  const row = object(input, ["schemaVersion", "manifestRef", "previousManifestRef", "scope", "ranges", "expectedRecords"]);
  version(row.schemaVersion, "schemaVersion");
  const manifestRef = reference(row.manifestRef, "manifestRef");
  const previous = "previousManifestRef" in row ? { previousManifestRef: reference(row.previousManifestRef, "previousManifestRef") } : {};
  if (previous.previousManifestRef === manifestRef) invalid("previousManifestRef");
  const scope = scopeOf(row.scope);
  const budget: Budget = { limits: resolveVerificationLimits(limits), blocks: 0, identities: 0, bytes: 0 };
  const inputRanges = list(row.ranges, "ranges", budget.limits);
  const ranges: ManifestRange[] = [];
  const hashes = new Set<string>();
  let next = scope.startSlot;
  let total = 0n;
  let unresolved = false;
  let prior: ManifestBlock | undefined;
  let afterPrior = 0;
  for (let i = 0; i < inputRanges.length; i++) {
    const range = object(item(inputRanges, i), ["status", "startSlot", "endSlotExclusive", "evidenceRef", "blocks"]);
    const { status } = range;
    const startSlot = integer(range.startSlot, "startSlot");
    const endSlotExclusive = integer(range.endSlotExclusive, "endSlotExclusive", slotLimit);
    if (startSlot !== next || endSlotExclusive <= startSlot || endSlotExclusive > scope.endSlotExclusive) invalid("ranges");
    next = endSlotExclusive;
    if (status === "unknown" || status === "unavailable") {
      if ("blocks" in range || "evidenceRef" in range) invalid("ranges");
      unresolved = true;
      ranges.push(Object.freeze({ status, startSlot, endSlotExclusive }));
      continue;
    }
    const evidenceRef = reference(range.evidenceRef, "evidenceRef");
    if (status === "skipped") {
      if ("blocks" in range) invalid("blocks");
      ranges.push(Object.freeze({ status, startSlot, endSlotExclusive, evidenceRef }));
      continue;
    }
    if (status !== "missing" && status !== "available" && status !== "verified-empty") invalid("status");
    const rows = list(range.blocks, "blocks", budget.limits);
    if (BigInt(rows.length) !== endSlotExclusive - startSlot) invalid("blocks");
    budget.blocks += rows.length;
    assertWithinLimit("maxIntervals", budget.blocks, budget.limits);
    const blocks: ManifestBlock[] = [];
    for (let j = 0; j < rows.length; j++) {
      const block = readBlock(item(rows, j), scope, startSlot + BigInt(j), status === "verified-empty", budget);
      if (hashes.has(block.blockHash)) invalid("blockHash");
      hashes.add(block.blockHash);
      if (prior && block.parentSlot === prior.slot) {
        if (block.previousBlockhash !== prior.blockHash) invalid("previousBlockhash");
      } else if (block.parentSlot !== null) {
        if (prior && block.parentSlot < prior.slot) invalid("parentSlot");
        if (block.previousBlockhash !== null) {
          if (hashes.has(block.previousBlockhash)) invalid("previousBlockhash");
          hashes.add(block.previousBlockhash);
        }
        // Only intervening unresolved ranges can contain an unlisted parent.
        let possible = block.parentSlot < scope.startSlot;
        for (let k = afterPrior; k < ranges.length; k++) {
          const gap = ranges[k]!;
          if ((gap.status === "unknown" || gap.status === "unavailable") && gap.startSlot <= block.parentSlot && block.parentSlot < gap.endSlotExclusive)
            possible = true;
        }
        if (!possible) invalid("parentSlot");
      }
      prior = block;
      afterPrior = i + 1;
      total = integer(total + block.expectedRecords, "expectedRecords");
      blocks.push(block);
    }
    ranges.push(Object.freeze({ status, startSlot, endSlotExclusive, evidenceRef, blocks: Object.freeze(blocks) }));
  }
  if (next !== scope.endSlotExclusive) invalid("ranges");
  const expectedRecords = row.expectedRecords === null ? null : integer(row.expectedRecords, "expectedRecords");
  if (expectedRecords !== (unresolved ? null : total)) invalid("expectedRecords");
  const manifest: CoverageManifest = Object.freeze({ schemaVersion: 1, manifestRef, ...previous, scope, ranges: Object.freeze(ranges), expectedRecords });
  manifests.set(manifest, budget.limits);
  return manifest;
}

export function limitsOf(manifest: CoverageManifest) {
  return manifests.get(manifest) ?? invalid("manifest");
}

function matchRange(left: ManifestRange, right: ManifestRange, limits: VerificationLimits): boolean {
  if (left.status !== right.status || left.startSlot !== right.startSlot || left.endSlotExclusive !== right.endSlotExclusive) return false;
  if ("evidenceRef" in left && (!("evidenceRef" in right) || left.evidenceRef !== right.evidenceRef)) return false;
  if (!("blocks" in left) || !("blocks" in right)) return true;
  const blocks = right.blocks;
  return left.blocks.every((block, i) => {
    const other = blocks[i]!;
    if (
      block.blockHash !== other.blockHash ||
      block.parentSlot !== other.parentSlot ||
      block.previousBlockhash !== other.previousBlockhash ||
      block.expectedRecords !== other.expectedRecords
    )
      return false;
    const keys = other.identities;
    if (!block.identities || !keys) return block.identities === keys;
    return block.identities.every((id, j) => compareRecordIdentity(id, keys[j]!, limits) === 0);
  });
}

/** Exact comparison of normalized snapshots, including their evidence and scope. */
export function compareManifests(a: CoverageManifest, b: CoverageManifest): "identical" | "different" | "conflict" {
  const left = limitsOf(a);
  const right = limitsOf(b);
  if (a.manifestRef !== b.manifestRef) return "different";
  const limits = left.maxIdentifierBytes > right.maxIdentifierBytes ? left : right;
  const sameScope = (Object.keys(a.scope) as (keyof HistoricalScope)[]).every((key) => a.scope[key] === b.scope[key]);
  return sameScope &&
    a.previousManifestRef === b.previousManifestRef &&
    a.ranges.length === b.ranges.length &&
    a.ranges.every((range, i) => matchRange(range, b.ranges[i]!, limits))
    ? "identical"
    : "conflict";
}

/** The host must authenticate the entire snapshot, including its evidence,
 * scope and predecessor. A reference supplied by the manifest cannot do that. */
export function resolveExpectedCoverage(manifest: CoverageManifest, accept?: (snapshot: CoverageManifest) => boolean): ResolvedCoverage {
  const limits = limitsOf(manifest);
  const scope = manifest.scope;
  if (accept?.(manifest) !== true) {
    return Object.freeze({ status: "unknown", scope, trusted: false, missingRecords: null, positions: Object.freeze([]) });
  }
  const positions: PositionRange[] = [];
  const blocks: Index["blocks"] = new Map();
  let offset = 0n;
  let missingRecords = 0n;
  let knownPrefix = true;
  for (const range of manifest.ranges) {
    if (range.status === "unknown" || range.status === "unavailable") knownPrefix = false;
    if (range.status !== "available" && range.status !== "missing") continue;
    for (const block of range.blocks) {
      if (range.status === "missing") missingRecords += block.expectedRecords;
      if (!knownPrefix) continue;
      const end = offset + block.expectedRecords;
      positions.push(Object.freeze({ slot: block.slot, status: range.status, startPosition: offset, endPositionExclusive: end }));
      blocks.set(block.slot, { block, start: offset });
      offset = end;
    }
  }
  const expectation: CoverageExpectation =
    manifest.expectedRecords === null
      ? { status: "unknown", scope }
      : { status: "known", scope, manifestRef: manifest.manifestRef, expectedRecords: manifest.expectedRecords };
  const resolved = Object.freeze({ ...expectation, trusted: true, missingRecords, positions: Object.freeze(positions) });
  indexes.set(resolved, { manifest, limits, blocks });
  return resolved;
}

export interface RecordPosition {
  readonly manifestRef: string;
  readonly position: bigint;
}

function missing(field: string): never {
  throw new HistoryError("MISSING_EVIDENCE", "Unresolved historical position", { field });
}

function conflict(field: string): never {
  throw new HistoryError("CONFLICTING_EVIDENCE", "Record contradicts the expected coverage", { field });
}

// The validator guarantees a complete, sorted partition of the scope.
export function rangeAt(ranges: readonly ManifestRange[], slot: bigint): ManifestRange {
  let lo = 0,
    hi = ranges.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (ranges[mid]!.endSlotExclusive <= slot) lo = mid + 1;
    else hi = mid;
  }
  return ranges[lo]!;
}

function indexedBlock(coverage: ResolvedCoverage, identity: CanonicalRecordId) {
  const index = indexes.get(coverage) ?? missing("manifest");
  if (directoryBinding(coverage)) missing("asynchronousDirectory");
  const { scope } = coverage;
  validateRecordIdentity(identity, index.limits);
  if (identity.genesisHash !== scope.genesisHash) throw new HistoryError("NETWORK_MISMATCH", "Wrong record network");
  if (identity.programId !== scope.programId) conflict("programId");
  if (identity.slot < scope.startSlot || identity.slot >= scope.endSlotExclusive) conflict("slot");
  const indexed = index.blocks.get(identity.slot);
  if (!indexed) {
    const range = rangeAt(index.manifest.ranges, identity.slot);
    if (range.status === "verified-empty" || range.status === "skipped") conflict("slot");
    if ("blocks" in range && range.blocks[Number(identity.slot - range.startSlot)]!.blockHash !== identity.blockHash) conflict("blockHash");
    missing("slot");
  }
  const { block, start } = indexed;
  if (block.blockHash !== identity.blockHash) conflict("blockHash");
  return { block, start, index };
}

/** Keep inline lookups synchronous. Snapshot caller-owned identities before any page I/O. */
export function lookupPosition(coverage: ResolvedCoverage, identity: CanonicalRecordId): RecordPosition | Promise<RecordPosition> {
  const pages = pageBinding(coverage);
  if (!pages) return deriveRecordPosition(coverage, identity);
  if ("position" in pages) return pages.position(createRecordIdentity(identity, indexes.get(coverage)!.limits));
  const { start, index } = indexedBlock(coverage, identity);
  const key = createRecordIdentity(identity, index.limits);
  return pages.offset(key).then((offset) => Object.freeze({ manifestRef: index.manifest.manifestRef, position: start + offset }));
}

/** Look up a canonical identity's rank in a complete inline block index. */
export function deriveRecordPosition(coverage: ResolvedCoverage, identity: CanonicalRecordId): RecordPosition {
  const { block, start, index } = indexedBlock(coverage, identity);
  const keys = block.identities ?? missing("identities");
  let lo = 0,
    hi = keys.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const order = compareRecordIdentity(keys[mid]!, identity, index.limits);
    if (order === 0) return Object.freeze({ manifestRef: index.manifest.manifestRef, position: start + BigInt(mid) });
    if (order < 0) lo = mid + 1;
    else hi = mid;
  }
  return conflict("identity");
}

/** Reject stale references, out-of-range offsets and mismatched identities. */
export function validateRecordPosition(coverage: ResolvedCoverage, identity: CanonicalRecordId, candidate: RecordPosition): void {
  const expected = deriveRecordPosition(coverage, identity);
  checkPositionClaim(expected, candidate);
}

export function checkPositionClaim(expected: RecordPosition, candidate: RecordPosition): void {
  const claim = snapshotClaim(candidate);
  if (claim.manifestRef !== expected.manifestRef) conflict("manifestRef");
  if (claim.position !== expected.position) conflict("position");
}

export function snapshotClaim(candidate: RecordPosition) {
  const { manifestRef, position } = object(candidate, ["manifestRef", "position"]);
  if (typeof manifestRef !== "string") conflict("manifestRef");
  if (typeof position !== "bigint") conflict("position");
  return { manifestRef, position };
}
