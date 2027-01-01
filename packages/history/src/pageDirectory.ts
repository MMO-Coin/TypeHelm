import { byteView } from "./canonical.js";
import { ascii, sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import { isDigest } from "./frontier.js";
import { invalidManifest } from "./manifest.js";

/** Store immutable objects by their lowercase SHA-256. Enforce maxBytes before reading storage. */
export type ManifestPageReader = (digest: string, maxBytes: number) => Uint8Array | null | Promise<Uint8Array | null>;
export type ManifestPageWriter = (digest: string, bytes: Uint8Array) => void | Promise<void>;

export async function storePage(write: ManifestPageWriter, bytes: Uint8Array) {
  const digest = await sha256(bytes);
  await write(digest, bytes);
  return digest;
}

const stringify = (data: unknown) => JSON.stringify(data, (_, value) => (typeof value === "bigint" ? value.toString() : value));

export function checkBytes(length: number, limit: number, field = "maxManifestPageBytes") {
  if (length > limit) throw new HistoryError("LIMIT_EXCEEDED", "Metadata exceeds byte limit", { field, actual: length, allowed: limit });
}

export function encodeObject(value: unknown, maxBytes: number, field?: string) {
  const json = stringify(value);
  checkBytes(json.length, maxBytes, field);
  return ascii(json);
}

/** Snapshot the exact view before hashing. Canonical JSON also excludes escaped duplicate keys and rounded numbers. */
export async function authenticate(
  input: Uint8Array,
  digest: string,
  maxBytes: number,
  maxItems: number,
  field?: string,
  invalid = invalidManifest,
): Promise<unknown> {
  if (!isDigest(digest)) invalid("digest");
  const view = byteView(input, "metadata");
  checkBytes(view.length, maxBytes, field);
  const bytes = view.slice();
  if ((await sha256(bytes)) !== digest) throw new HistoryError("ARCHIVE_INTEGRITY_MISMATCH", "Metadata differs from its pin");
  return parseCanonicalMetadata(bytes, maxItems, invalid);
}

export function parseCanonicalMetadata(bytes: Uint8Array, maxItems: number, invalid: (field: string) => never): unknown {
  let text = "";
  for (let i = 0; i < bytes.length; i += 4096) text += String.fromCharCode(...bytes.subarray(i, i + 4096));
  if (/[^ -~]/.test(text)) invalid("encoding");
  // Bound JSON structure before materializing the object.
  const stack: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      while (++i < text.length && text[i] !== '"') if (text[i] === "\\") i++;
    } else if (c === "[" || c === "{") {
      if (stack.length >= 6) invalid("depth");
      stack.push(c === "[" ? maxItems : 12);
    } else if (c === "]" || c === "}") stack.pop();
    else if (c === "," && stack.length && --stack[stack.length - 1]! <= 0) throw new HistoryError("LIMIT_EXCEEDED", "Too many fields or entries in metadata");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    invalid("json");
  }
  if (stringify(value) !== text) invalid("encoding");
  return value;
}

export async function readObject(read: ManifestPageReader, digest: string, maxBytes: number, maxItems: number) {
  const input = await read(digest, maxBytes);
  if (input === null) throw new HistoryError("MISSING_EVIDENCE", "Missing manifest page or directory");
  return authenticate(input, digest, maxBytes, maxItems);
}

// A v1 directory uses eight hashes per branch. Carry full groups up the
// tree and flush the short right edge at EOF. No flat page list is retained.
export function pageDirectory(write: ManifestPageWriter, maxBytes: number, fanout = 8) {
  const levels: string[][] = [];
  const store = (bytes: Uint8Array) => storePage(write, bytes);
  async function add(level: number, hash: string): Promise<void> {
    const group = (levels[level] ??= []);
    group.push(hash);
    if (group.length === fanout) await flush(level);
  }
  async function flush(level: number) {
    const bytes = encodeObject(levels[level], maxBytes);
    levels[level] = [];
    await add(level + 1, await store(bytes));
  }
  return {
    async append(bytes: Uint8Array) {
      await add(0, await store(bytes));
    },
    async finish() {
      for (let i = 0; i < levels.length; i++) {
        if (i === levels.length - 1 && levels[i]!.length === 1) return levels[i]![0]!;
        if (levels[i]!.length) await flush(i);
      }
      return null;
    },
  };
}

// During the initial ordered scan, retain just the last branch at each depth.
// Random reads after opening start from the pin again on every cache miss.
export type DirectoryPath = Map<number, { digest: string; children: string[] }>;

/** The ordinal and page count determine every branch and child count, including short tails. */
export async function pageDigest(
  read: ManifestPageReader,
  root: string,
  count: number,
  ordinal: number,
  maxBytes: number,
  path?: DirectoryPath,
  fanout = 8,
  cached?: (pin: string, size: number) => Promise<unknown>,
) {
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= count || fanout < 2 || fanout > 64)
    invalidManifest("ordinal");
  const widths: number[] = [];
  for (let width = 1; width < count; width *= fanout) widths.push(width);
  let digest = root;
  while (widths.length) {
    const width = widths.pop()!;
    const saved = path?.get(width);
    const children = saved?.digest === digest ? saved.children : await (cached ? cached(digest, fanout) : readObject(read, digest, maxBytes, fanout));
    if (!Array.isArray(children) || children.length !== Math.ceil(count / width) || !children.every(isDigest)) invalidManifest("directory");
    path?.set(width, { digest, children });
    const child = Math.floor(ordinal / width);
    digest = children[child]!;
    ordinal -= child * width;
    count = Math.min(count - child * width, width);
  }
  return digest;
}
