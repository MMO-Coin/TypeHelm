import { byteView } from "./canonical.js";
import { sha256, snapshotDigest } from "./digest.js";
import { HistoryError } from "./errors.js";
import { isDigest } from "./frontier.js";
import { encodeRecordIdentity } from "./identity.js";
import { assertWithinLimit, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { invalidManifest, limitsOf, validateManifest, type CoverageManifest } from "./manifest.js";

export function portableHeader({ schemaVersion, manifestRef, previousManifestRef, scope, expectedRecords }: Omit<CoverageManifest, "ranges">) {
  return { schemaVersion, manifestRef, ...(previousManifestRef === undefined ? {} : { previousManifestRef }), scope, expectedRecords };
}

// Every v1 string is printable ASCII. Escaping quotes and backslashes with
// JSON.stringify therefore gives a byte length equal to the character count.
const decimal = (_key: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value);

function* parts(manifest: CoverageManifest, limits: VerificationLimits, inline = true) {
  yield JSON.stringify(portableHeader(manifest), decimal).slice(0, -1) + ',"ranges":[';
  for (const [i, range] of manifest.ranges.entries()) {
    if (i) yield ",";
    const { status, startSlot, endSlotExclusive } = range;
    const evidenceRef = "evidenceRef" in range ? range.evidenceRef : undefined;
    const head = JSON.stringify({ status, startSlot, endSlotExclusive, evidenceRef }, decimal);
    if (!("blocks" in range)) {
      yield head;
      continue;
    }
    yield head.slice(0, -1) + ',"blocks":[';
    for (const [j, block] of range.blocks.entries()) {
      if (j) yield ",";
      const { identities, ...fields } = block;
      const text = JSON.stringify(fields, decimal);
      if (!inline || !identities) {
        yield text;
        continue;
      }
      yield text.slice(0, -1) + ',"identities":[';
      for (const [k, identity] of identities.entries()) {
        yield k ? ',"' : '"';
        yield encodeRecordIdentity(identity, limits);
        yield '"';
      }
      yield "]}";
    }
    yield "]}";
  }
  yield "]}";
}

/** Bound the block table before the page writer consumes any identity stream. */
export function manifestSkeleton(manifest: CoverageManifest, maxBytes: number) {
  let text = "";
  for (const part of parts(manifest, limitsOf(manifest), false)) {
    if (typeof part !== "string") invalidManifest("identities");
    if (text.length + part.length > maxBytes)
      throw new HistoryError("LIMIT_EXCEEDED", "Manifest block table exceeds catalog limit", { field: "maxCatalogBytes" });
    text += part;
  }
  return text;
}

/** Encode a validated snapshot in the observer's compact UTF-8 field order. */
export function encodeCoverageManifest(manifest: CoverageManifest): Uint8Array {
  const limits = limitsOf(manifest);
  // Measure first so even a count-only manifest cannot force a large output
  // allocation. The snapshot and its identity bytes are immutable between passes.
  let length = 0;
  for (const part of parts(manifest, limits)) {
    length += typeof part === "string" ? part.length : 2 * part.length;
    assertWithinLimit("maxInFlightBytes", length, limits);
  }
  const result = new Uint8Array(length);
  const digits = "0123456789abcdef";
  let offset = 0;
  for (const part of parts(manifest, limits)) {
    if (typeof part === "string") {
      for (let i = 0; i < part.length; i++) result[offset++] = part.charCodeAt(i);
    } else {
      for (const byte of part) {
        result[offset++] = digits.charCodeAt(byte >> 4);
        result[offset++] = digits.charCodeAt(byte & 15);
      }
    }
  }
  return result;
}

function boundedBytes(input: Uint8Array, limits: VerificationLimits) {
  const bytes = byteView(input, "manifest");
  assertWithinLimit("maxInFlightBytes", bytes.length, limits);
  return bytes;
}

// JSON.parse discards duplicate keys and rounds numeric tokens. Check those
// before parsing, and bound nesting and collection sizes before materialization.
function preflight(text: string, limits: VerificationLimits) {
  const stack: (Set<string> | null)[] = [];
  // Nonempty v1 arrays occur at fixed depths. Count blocks and identities
  // across the entire file, even when many short arrays share one budget.
  const totals = { 2: 0, 4: 0, 6: 0 };
  function countItem(depth: number) {
    if (depth !== 2 && depth !== 4 && depth !== 6) invalidManifest("array");
    assertWithinLimit("maxIntervals", ++totals[depth], limits);
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const parent = stack[stack.length - 1];
    if (c === "{" || c === "[") {
      // manifest / ranges / range / blocks / block / identities
      if (stack.length >= 6) invalidManifest("depth");
      if (c === "[") countItem(stack.length + 1);
      stack.push(c === "{" ? new Set<string>() : null);
    } else if (c === "}" || c === "]") {
      if (parent === undefined || (parent === null) !== (c === "]")) invalidManifest("json");
      stack.pop();
    } else if (c === "," && parent === null) {
      countItem(stack.length);
    } else if (c === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === "\\") i++;
      if (i >= text.length) invalidManifest("json");
      let next = i + 1;
      while (next < text.length && /[ \r\n\t]/.test(text[next]!)) next++;
      if (text[next] !== ":") continue;
      // The largest v1 object (scope) has seven keys. Even escaped field names are short.
      if (!(parent instanceof Set) || parent.size >= 7 || i - start > 1 + 6 * "previousManifestRef".length) invalidManifest("fields");
      const key = JSON.parse(text.slice(start, i + 1)) as string;
      if (parent.has(key)) invalidManifest("duplicateKey");
      parent.add(key);
    } else if (c >= "0" && c <= "9") {
      const start = i;
      while (i + 1 < text.length && text[i + 1]! >= "0" && text[i + 1]! <= "9") i++;
      if (i - start >= 10) invalidManifest("version");
    } else if (c === "-" || c === "." || c === "e" || c === "E") invalidManifest("version");
  }
}

function parse(bytes: Uint8Array, limits: VerificationLimits) {
  // All v1 names and values are ASCII, as is JSON whitespace. This rejects
  // malformed UTF-8 and BOMs without requiring DOM or Node declarations.
  let text = "";
  for (let i = 0; i < bytes.length; i += 4096) {
    const chunk = String.fromCharCode(...bytes.subarray(i, i + 4096));
    if (/[^\x00-\x7f]/.test(chunk)) invalidManifest("utf8");
    text += chunk;
  }
  let value: unknown;
  try {
    preflight(text, limits);
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof HistoryError) throw error;
    invalidManifest("json");
  }
  return validateManifest(value, limits);
}

/** Decode and structurally validate a v1 file. The host still decides whether to trust it. */
export function decodeCoverageManifest(input: Uint8Array, overrides?: Partial<VerificationLimits>): CoverageManifest {
  const limits = resolveVerificationLimits(overrides);
  return parse(boundedBytes(input, limits), limits);
}

/** Normalized THCP/manifest/1 fingerprint used by coverage cursors and THMR v1. */
export async function computeManifestDigest(manifest: CoverageManifest): Promise<string> {
  return snapshotDigest(manifest, limitsOf(manifest), () => {});
}

/** Check the observer's exact file SHA-256 and decode the same private byte snapshot. */
export async function verifyManifestPin(input: Uint8Array, manifestSha256: string, overrides?: Partial<VerificationLimits>): Promise<CoverageManifest> {
  if (!isDigest(manifestSha256)) invalidManifest("manifestSha256");
  const limits = resolveVerificationLimits(overrides);
  const bytes = boundedBytes(input, limits).slice();
  if ((await sha256(bytes)) !== manifestSha256)
    throw new HistoryError("ARCHIVE_INTEGRITY_MISMATCH", "Manifest file differs from the trusted pin", { field: "manifestSha256" });
  return parse(bytes, limits);
}
