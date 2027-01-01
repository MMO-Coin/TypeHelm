import { stale } from "./checkpoint.js";
import { HistoryError } from "./errors.js";
import { durable, type CheckpointDatabase } from "./store.js";

type Awaitable<T> = T | Promise<T>;
export interface CompressionPart {
  readonly bytes: Uint8Array;
  readonly digest: string;
}

/** One immutable part per complete compressed frame. A contiguous prefix is
 * the durable cursor. Implement append atomically, including its index check. */
export interface CompressionStore {
  nextIndex(archiveId: string): Awaitable<bigint>;
  read(archiveId: string, index: bigint, maxBytes: number): Awaitable<CompressionPart | null>;
  append(archiveId: string, index: bigint, part: CompressionPart): Awaitable<"committed" | "duplicate" | "conflict">;
}

// SQLite's signed integers cannot represent every u64 ordinal. Fixed-width
// decimal keys preserve numeric ordering for the indexed prefix lookup.
const key = (index: bigint) => index.toString().padStart(20, "0");

export function createSqliteCompressionStore(db: CheckpointDatabase): CompressionStore {
  durable(db);
  db.exec(
    "CREATE TABLE IF NOT EXISTS main.typehelm_history_compression (archive TEXT NOT NULL, ordinal TEXT NOT NULL, digest TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(archive, ordinal)) WITHOUT ROWID",
  );
  const last = db.prepare(
    "SELECT CASE WHEN length(ordinal)=20 THEN ordinal END AS last_key FROM main.typehelm_history_compression WHERE archive=? ORDER BY ordinal DESC LIMIT 1",
  );
  const get = db.prepare(
    "SELECT length(data) AS n, CASE WHEN length(data)<=? THEN data END AS data, CASE WHEN length(digest)=64 THEN digest END AS digest FROM main.typehelm_history_compression WHERE archive=? AND ordinal=?",
  );
  const matches = db.prepare("SELECT data=? AND digest=? AS same FROM main.typehelm_history_compression WHERE archive=? AND ordinal=?");
  const put = db.prepare("INSERT INTO main.typehelm_history_compression (archive,ordinal,digest,data) VALUES (?,?,?,?)");

  function nextIndex(id: string) {
    const row = last.get(id);
    if (!row) return 0n;
    if (typeof row.last_key !== "string" || !/^\d{20}$/.test(row.last_key)) stale("Invalid compression cursor");
    return BigInt(row.last_key) + 1n;
  }
  function read(id: string, index: bigint, maxBytes: number) {
    const row = get.get(maxBytes, id, key(index));
    if (!row) return null;
    if (Number(row.n) > maxBytes) throw new HistoryError("LIMIT_EXCEEDED", "Compression part exceeds read limit", { allowed: maxBytes, actual: Number(row.n) });
    if (!(row.data instanceof Uint8Array) || typeof row.digest !== "string") stale("Invalid compression part");
    return { bytes: row.data, digest: row.digest };
  }
  function append(id: string, index: bigint, part: CompressionPart) {
    durable(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (nextIndex(id) !== index) {
        const same = matches.get(part.bytes, part.digest, id, key(index))?.same;
        db.exec("ROLLBACK");
        return same ? ("duplicate" as const) : ("conflict" as const);
      }
      put.run(id, key(index), part.digest, part.bytes);
      db.exec("COMMIT");
      return "committed" as const;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }
  return Object.freeze({ nextIndex, read, append });
}
