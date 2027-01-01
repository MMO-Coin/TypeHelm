import { HistoryError } from "./errors.js";
import { encodeRecordIdentity } from "./identity.js";
import { assertWithinLimit, type VerificationLimits } from "./limits.js";
import { acceptedManifest, pageBinding, type CoverageManifest, type ManifestBlock, type ManifestRange, type ResolvedCoverage } from "./manifest.js";

export function hex(bytes: Uint8Array): string {
  let text = "";
  for (const value of bytes) text += value.toString(16).padStart(2, "0");
  return text;
}

export function ascii(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 32 || code > 126) throw new HistoryError("INVALID_RECORD", "Expected ASCII hash input");
    bytes[i] = code;
  }
  return bytes;
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const subtle = (globalThis as { crypto?: { subtle?: { digest(name: string, data: Uint8Array): Promise<ArrayBuffer> } } }).crypto?.subtle;
  if (!subtle) throw new HistoryError("MISSING_EVIDENCE", "Web Crypto is required for history hashing");
  return hex(new Uint8Array(await subtle.digest("SHA-256", bytes)));
}

export function fieldBytes(fields: readonly unknown[]) {
  return ascii(JSON.stringify(fields, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

export function hashFields(fields: readonly unknown[]) {
  return sha256(fieldBytes(fields));
}

// Hash bounded groups of canonical fields instead of serializing a whole
// manifest or a batch of evidence into a second large buffer.
export function groupedHash(domain: string, check: () => void) {
  let state = domain;
  let chunk: unknown[] = [];
  function push(field: unknown) {
    chunk.push(field);
    if (chunk.length === 64) {
      check();
      const next = hashFields([state, chunk]);
      chunk = [];
      return next.then((hash) => {
        state = hash;
      });
    }
  }
  return { push, finish: () => hashFields([state, chunk]) };
}

export async function hashList(domain: string, fields: Iterable<unknown>, check: () => void) {
  const group = groupedHash(domain, check);
  for (const field of fields) {
    const pending = group.push(field);
    if (pending) await pending;
  }
  return group.finish();
}

export const manifestDomain = "THCP/manifest/1";
export function manifestHeader(manifest: Omit<CoverageManifest, "ranges">) {
  return [manifest.manifestRef, manifest.previousManifestRef, manifest.scope, manifest.expectedRecords];
}
export function manifestRange(range: Pick<ManifestRange, "status" | "startSlot" | "endSlotExclusive"> & { readonly evidenceRef?: string }) {
  return [range.status, range.startSlot, range.endSlotExclusive, "evidenceRef" in range ? range.evidenceRef : null];
}
export function manifestBlock(block: ManifestBlock, indexed: boolean) {
  return [block.slot, block.blockHash, block.parentSlot, block.previousBlockhash, block.expectedRecords, indexed ? Number(block.expectedRecords) : null];
}

function* manifestFields(manifest: CoverageManifest, limits: VerificationLimits) {
  yield manifestHeader(manifest);
  for (const range of manifest.ranges) {
    yield manifestRange(range);
    if (!("blocks" in range)) continue;
    for (const block of range.blocks) {
      yield manifestBlock(block, !!block.identities);
      for (const identity of block.identities ?? []) yield hex(encodeRecordIdentity(identity, limits));
    }
  }
}

// Validated manifests are immutable. Reuse one completed digest per snapshot
// so checking many proofs does not re-encode every identity for each leaf.
const manifestHashes = new WeakMap<CoverageManifest, { limits: VerificationLimits; hash: string }>();

export async function manifestDigest(coverage: ResolvedCoverage | undefined, limits: VerificationLimits, check: () => void) {
  if (!coverage) return null;
  check();
  const pages = pageBinding(coverage);
  if (pages) {
    assertWithinLimit("maxRecordBytes", pages.largestKey, limits);
    assertWithinLimit("maxIdentifierBytes", pages.largestIdentifier, limits);
    return pages.digest;
  }
  return snapshotDigest(acceptedManifest(coverage), limits, check);
}

/** The fingerprint is independent of the host's decision to trust a snapshot. */
export async function snapshotDigest(manifest: CoverageManifest, limits: VerificationLimits, check: () => void) {
  const cached = manifestHashes.get(manifest);
  // Identity encoding enforces both caps. A stricter caller must revalidate.
  if (cached && limits.maxRecordBytes >= cached.limits.maxRecordBytes && limits.maxIdentifierBytes >= cached.limits.maxIdentifierBytes) return cached.hash;
  const hash = await hashList(manifestDomain, manifestFields(manifest, limits), check);
  check();
  manifestHashes.set(manifest, { limits, hash });
  return hash;
}
