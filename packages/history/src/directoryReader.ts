import { HistoryError } from "./errors.js";
import { isDigest } from "./frontier.js";
import { assertWithinLimit, type VerificationLimits } from "./limits.js";
import { invalidManifest as invalid } from "./manifest.js";
import { PageCache } from "./pageCache.js";
import { encodeObject, readObject, storePage, type ManifestPageReader, type ManifestPageWriter } from "./pageDirectory.js";
import type { ReconstructionLimits } from "./reconstructionLimits.js";
import type { CheckpointDatabase } from "./store.js";

/** A fresh, exact insert-if-absent set for each validation pass. Large hosts
 * can back it with a private temporary unique index and discard it on return. */
export type DirectoryScratch = (kind: "block" | "part") => (key: string) => boolean | Promise<boolean>;

/** Use one dedicated connection per job, with file-backed temp storage for
 * large inputs. Closing it releases every temporary set, even after failure.
 * Each pass is independent, including concurrent catalog and manifest reads. */
export function createSqliteDirectoryScratch(db: CheckpointDatabase): DirectoryScratch {
  db.exec("CREATE TEMP TABLE typehelm_directory_keys (pass INTEGER NOT NULL, key TEXT NOT NULL, PRIMARY KEY(pass,key)) WITHOUT ROWID");
  const insert = db.prepare("INSERT INTO temp.typehelm_directory_keys(pass,key) VALUES (?,?) ON CONFLICT DO NOTHING RETURNING 1 AS added");
  let pass = 0;
  return () => {
    const id = ++pass;
    return (key) => insert.get(id, key) !== undefined;
  };
}
export interface DirectoryOptions {
  readonly verificationLimits?: Partial<VerificationLimits>;
  readonly limits?: Partial<ReconstructionLimits>;
  readonly abortSignal?: { readonly aborted: boolean };
  readonly scratch?: DirectoryScratch;
}
export function uniqueKeys(kind: "block" | "part", limits: VerificationLimits, scratch?: DirectoryScratch) {
  if (scratch) return scratch(kind);
  const keys = new Set<string>();
  let bytes = 0;
  return (key: string) => {
    if (keys.has(key)) return false;
    assertWithinLimit("maxIntervals", keys.size + 1, limits);
    bytes += key.length;
    assertWithinLimit("maxInFlightBytes", bytes, limits);
    keys.add(key);
    return true;
  };
}
export function width(value: unknown, limits: VerificationLimits, field: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new HistoryError("INVALID_LIMIT", "Invalid directory width", { field });
  assertWithinLimit("maxIntervals", value, limits);
  return value;
}
export function branching(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 2 || value > 64)
    throw new HistoryError("INVALID_LIMIT", "Directory fan-out must be between 2 and 64", { field: "fanout" });
  return value;
}
export function cancellation(signal: DirectoryOptions["abortSignal"]) {
  return () => {
    if (signal?.aborted) throw new HistoryError("ABORTED", "Directory operation cancelled");
  };
}
export function pageReader(read: ManifestPageReader, caps: ReconstructionLimits, check: () => void) {
  const cache = new PageCache<unknown, string>(caps.maxActiveManifestPages);
  const load: ManifestPageReader = (pin, max) => {
    check();
    return read(pin, max);
  };
  return {
    load,
    stats: () => cache.stats(),
    async page(pin: string, items: number) {
      check();
      const value = await cache.get(pin, () => readObject(load, pin, caps.maxManifestPageBytes, items));
      check();
      return value;
    },
  };
}

// Each link carries exclusive slot and resolved position bounds. Positions
// stop increasing at the first unknown count. Only the right edge may be short.
type Link = readonly [digest: string, slot: bigint, position: bigint];
export function blockDirectory(write: ManifestPageWriter, cap: number, fanout: number) {
  const levels: Link[][] = [];
  let count = 0n;
  async function add(level: number, link: Link): Promise<void> {
    const links = (levels[level] ??= []);
    links.push(link);
    if (links.length === fanout) await flush(level);
  }
  async function flush(level: number) {
    const links = levels[level]!;
    levels[level] = [];
    const [, slot, position] = links.at(-1)!;
    const pin = await storePage(write, encodeObject(links, cap));
    await add(level + 1, [pin, slot, position]);
  }
  return {
    async append(data: Uint8Array, slot: bigint, position: bigint) {
      await add(0, [await storePage(write, data), slot, position]);
      count++;
    },
    async finish() {
      for (let i = 0; i < levels.length; i++) {
        if (i === levels.length - 1 && levels[i]!.length === 1) return { pageCount: count, root: levels[i]![0]![0] };
        if (levels[i]!.length) await flush(i);
      }
      return invalid("emptyDirectory");
    },
  };
}

export function bound(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > 1n << 64n) invalid("directoryBound");
  return BigInt(value);
}
export function blockReader(io: ReturnType<typeof pageReader>, root: string, count: bigint, fanout: number) {
  if (!isDigest(root) || count < 1n || count > 1n << 64n) invalid("directory");
  const widths: bigint[] = [];
  for (let w = 1n; w < count; w *= BigInt(fanout)) widths.push(w);
  // Keep one compact branch per level during the initial scan. Concurrent
  // random seeks never retain a sibling list across an await.
  type Path = Map<number, { pin: string; links: Link[] }>;
  async function seek(kind: "ordinal" | "slot" | "position" | "transaction", target: bigint, path?: Path) {
    let pin = root,
      offset = 0n,
      remaining = count,
      anchor: Link | undefined;
    for (let level = widths.length - 1; level >= 0; level--) {
      const span = widths[level]!;
      const saved = path?.get(level);
      let links: Link[];
      if (saved?.pin === pin) links = saved.links;
      else {
        const raw = await io.page(pin, Math.max(3, fanout));
        if (!Array.isArray(raw) || raw.length !== Number((remaining - 1n) / span + 1n)) invalid("branch");
        links = [];
        for (const link of raw) {
          if (!Array.isArray(link) || link.length !== 3 || !isDigest(link[0])) invalid("link");
          const slot = bound(link[1]),
            pos = bound(link[2]);
          const prev = links.at(-1);
          if (prev && (slot <= prev[1] || pos < prev[2])) invalid("anchor");
          links.push([link[0], slot, pos]);
        }
        path?.set(level, { pin, links });
      }
      const tail = links.at(-1)!;
      if (anchor && (tail[1] !== anchor[1] || tail[2] !== anchor[2])) invalid("anchor");
      const i = kind === "ordinal" ? Number((target - offset) / span) : links.findIndex((link) => target < link[kind === "slot" ? 1 : 2]);
      if (i < 0 && kind === "transaction") throw new HistoryError("CONFLICTING_EVIDENCE", "Transaction outside indexed block");
      anchor = links[i];
      if (!anchor) invalid("anchor");
      pin = anchor[0];
      const skip = BigInt(i) * span;
      offset += skip;
      remaining = remaining - skip < span ? remaining - skip : span;
    }
    return { pin, offset, anchor };
  }
  return {
    seek,
    async *scan() {
      const path: Path = new Map();
      for (let i = 0n; i < count; i++) yield await seek("ordinal", i, path);
    },
  };
}
