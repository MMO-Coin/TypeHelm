import { groupedHash, hex, manifestBlock, manifestDomain, manifestHeader, manifestRange } from "./digest.js";
import { uniqueKeys, type DirectoryScratch } from "./directoryReader.js";
import { encodeRecordIdentity } from "./identity.js";
import { assertWithinLimit, type VerificationLimits } from "./limits.js";
import {
  blockDescriptor,
  checkManifestKey,
  invalidManifest as invalid,
  manifestObject as object,
  manifestInteger as integer,
  manifestReference as ref,
  manifestVersion,
  readKey,
  scopeOf,
  type ManifestBlock,
  type ManifestRange,
  type CoverageManifest,
} from "./manifest.js";
import type { CanonicalRecordId } from "./types.js";

export type Sequence<T> = Iterable<T> | AsyncIterable<T>;
type Header = Omit<CoverageManifest, "ranges">;
type Descriptor = Omit<ManifestBlock, "identities"> & { readonly identities?: Sequence<CanonicalRecordId> };
type RangeHeader = Pick<ManifestRange, "startSlot" | "endSlotExclusive" | "status"> & { readonly evidenceRef?: string };
export type DirectoryManifest = Header & { readonly ranges: Sequence<RangeHeader & { readonly blocks?: Sequence<Descriptor> }> };
export type BlockRow = { range: RangeHeader; block: ManifestBlock | null; start: bigint | null; identityRoot: string | null };

export function headerOf(input: unknown, writing = false) {
  const keys = ["schemaVersion", "manifestRef", "previousManifestRef", "scope", "expectedRecords"];
  const row = object(input, writing ? [...keys, "ranges"] : keys);
  manifestVersion(row.schemaVersion, "schemaVersion");
  const manifestRef = ref(row.manifestRef, "manifestRef");
  const previous = "previousManifestRef" in row ? { previousManifestRef: ref(row.previousManifestRef, "previousManifestRef") } : {};
  if (previous.previousManifestRef === manifestRef) invalid("previousManifestRef");
  return Object.freeze({
    schemaVersion: 1 as const,
    manifestRef,
    ...previous,
    scope: scopeOf(row.scope),
    expectedRecords: row.expectedRecords === null ? null : integer(row.expectedRecords, "expectedRecords"),
  });
}

export function rangeHeader(value: unknown, writing = false) {
  const keys = ["startSlot", "endSlotExclusive", "status", "evidenceRef"];
  const row = object(value, writing ? [...keys, "blocks"] : keys);
  const { status } = row;
  const startSlot = integer(row.startSlot, "startSlot"),
    endSlotExclusive = integer(row.endSlotExclusive, "endSlotExclusive", 1n << 64n);
  if (startSlot >= endSlotExclusive) invalid("ranges");
  if (status === "unknown" || status === "unavailable") {
    if ("evidenceRef" in row || "blocks" in row) invalid("ranges");
    return { status, startSlot, endSlotExclusive } as const;
  }
  if (status !== "available" && status !== "missing" && status !== "skipped" && status !== "verified-empty") invalid("status");
  if (writing && "blocks" in row === (status === "skipped")) invalid("blocks");
  return { status, startSlot, endSlotExclusive, evidenceRef: ref(row.evidenceRef, "evidenceRef") } as const;
}

export function descriptor(value: unknown, empty: boolean, writing = false) {
  const keys = ["slot", "blockHash", "parentSlot", "previousBlockhash", "expectedRecords"];
  const row = object(value, writing ? [...keys, "identities"] : keys);
  if ("identities" in row && row.identities === undefined) invalid("identities");
  return blockDescriptor(row, integer(row.slot, "slot"), empty);
}

// The same state machine validates the producer stream and the independently
// reopened pages. Physical page boundaries never emit logical hash fields.
export function blockSequence(header: Header, limits: VerificationLimits, check: () => void, scratch?: DirectoryScratch) {
  const hash = groupedHash(manifestDomain, check);
  hash.push(manifestHeader(header));
  const insert = uniqueKeys("block", limits, scratch);
  const slots = { unknown: 0n, skipped: 0n, unavailable: 0n, "verified-empty": 0n, available: 0n };
  let next = header.scope.startSlot,
    known = 0n,
    prefix = 0n,
    missing = 0n,
    unresolved = false;
  let prior: ManifestBlock | undefined, active: RangeHeader | undefined;
  let largestKey = 0,
    largestIdentifier = 0;
  const gaps: { startSlot: bigint; endSlotExclusive: bigint }[] = [];
  async function begin(range: RangeHeader, block: ManifestBlock | null, indexed: boolean) {
    check();
    const { status, startSlot, endSlotExclusive } = range;
    if (!active || next === active.endSlotExclusive) {
      if (startSlot !== next || endSlotExclusive > header.scope.endSlotExclusive) invalid("ranges");
      active = range;
      slots[status === "missing" ? "unavailable" : status] += endSlotExclusive - startSlot;
      const pending = hash.push(manifestRange(range));
      if (pending) await pending;
    } else if (
      active !== range &&
      (active.status !== status || active.startSlot !== startSlot || active.endSlotExclusive !== endSlotExclusive || active.evidenceRef !== range.evidenceRef)
    )
      invalid("rangeContinuation");
    if (status === "skipped" || status === "unknown" || status === "unavailable") {
      if (block || indexed) invalid("blocks");
      if (status !== "skipped") {
        unresolved = true;
        // Only parent membership uses this union. The fingerprint above
        // still includes every logical boundary, status and evidence ref.
        const tail = gaps.at(-1);
        if (tail?.endSlotExclusive === startSlot) tail.endSlotExclusive = endSlotExclusive;
        else {
          assertWithinLimit("maxIntervals", gaps.length + 1, limits);
          gaps.push({ startSlot, endSlotExclusive });
        }
      }
      next = endSlotExclusive;
      return null;
    }
    if (!block || block.slot !== next || next >= endSlotExclusive) invalid("blockSlot");
    if ((await insert(block.blockHash)) !== true) invalid("blockHash");
    if (prior && block.parentSlot === prior.slot) {
      if (prior.blockHash !== block.previousBlockhash) invalid("previousBlockhash");
    } else if (block.parentSlot !== null) {
      const parent = block.parentSlot;
      if (prior && parent < prior.slot) invalid("parentSlot");
      if (parent >= header.scope.startSlot && !gaps.some((g) => g.startSlot <= parent && parent < g.endSlotExclusive)) invalid("parentSlot");
      if ((await insert(block.previousBlockhash!)) !== true) invalid("previousBlockhash");
    }
    gaps.length = 0;
    prior = block;
    const start = unresolved ? null : prefix;
    known = integer(known + block.expectedRecords, "expectedRecords");
    if (status === "missing") missing += block.expectedRecords;
    if (!unresolved) prefix = known;
    next++;
    if (indexed && (!block.expectedRecords || block.expectedRecords > BigInt(Number.MAX_SAFE_INTEGER))) invalid("indexedCount");
    const pending = hash.push(manifestBlock(block, indexed));
    if (pending) await pending;
    return start;
  }
  function identities(block: ManifestBlock) {
    let previous: CanonicalRecordId | undefined;
    return async (value: unknown) => {
      check();
      const id = readKey(value, { limits, bytes: 0 });
      checkManifestKey(id, previous, header.scope, block, limits);
      previous = id;
      const raw = encodeRecordIdentity(id, limits);
      largestKey = Math.max(largestKey, raw.length);
      largestIdentifier = Math.max(largestIdentifier, id.transactionId.bytes.length);
      const key = hex(raw);
      const pending = hash.push(key);
      if (pending) await pending;
      return { key, transactionIndex: id.transactionIndex };
    };
  }
  return {
    begin,
    identities,
    get next() {
      return next;
    },
    get prefix() {
      return prefix;
    },
    async finish() {
      if (next !== header.scope.endSlotExclusive || header.expectedRecords !== (unresolved ? null : known)) invalid("expectedRecords");
      const digest = await hash.finish();
      check();
      return { digest, known, missing, slots: Object.freeze(slots), prefix, largestKey, largestIdentifier };
    },
  };
}
