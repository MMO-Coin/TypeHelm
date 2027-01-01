import { stale, type VerificationCursor } from "./checkpoint.js";
import { HistoryError } from "./errors.js";
import type { VerificationBatch } from "./stream.js";

export interface CheckpointCommit {
  readonly expected: Uint8Array | null;
  readonly checkpoint: Uint8Array;
  readonly cursor: VerificationCursor;
  readonly batch: VerificationBatch;
}

type Awaitable<T> = T | Promise<T>;

/** The host persists batch results and the new head in one durable transaction.
 * Compare exact bytes. A mismatched predecessor must never be overwritten. */
export interface CheckpointStore {
  load(partitionId: string, maxBytes: number): Awaitable<Uint8Array | null>;
  commit(change: CheckpointCommit): Awaitable<"committed" | "duplicate" | "conflict">;
}

type Parameter = string | Uint8Array | number;

/** Structural subset of a synchronous SQLite connection, supplied and owned by the host. */
export interface CheckpointDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: Parameter[]): Record<string, unknown> | undefined;
    run(...args: Parameter[]): unknown;
  };
}

export function durable(db: CheckpointDatabase) {
  const mode = db.prepare("PRAGMA main.journal_mode").get()?.journal_mode;
  const sync = Number(db.prepare("PRAGMA main.synchronous").get()?.synchronous);
  if (!((mode === "wal" && (sync === 2 || sync === 3)) || (mode === "delete" && sync === 3)))
    throw new HistoryError("INVALID_CHECKPOINT_STORE", "Use a file database with WAL and FULL or DELETE and EXTRA synchronization");
}

/** The sink runs synchronously inside the same SQLite write transaction.
 * Only perform writes on this connection. Do not start or end transactions. */
export function createSqliteCheckpointStore(
  db: CheckpointDatabase,
  save: (batch: VerificationBatch, cursor: VerificationCursor) => undefined,
): CheckpointStore {
  durable(db);
  if (typeof save !== "function" || save.constructor.name === "AsyncFunction")
    throw new HistoryError("INVALID_CHECKPOINT_STORE", "A synchronous result writer is required");
  db.exec("CREATE TABLE IF NOT EXISTS main.typehelm_history_heads (partition_id TEXT PRIMARY KEY, head BLOB NOT NULL) WITHOUT ROWID");
  const read = db.prepare(
    "SELECT length(head) AS n, CASE WHEN length(head) <= ? THEN head END AS value FROM main.typehelm_history_heads WHERE partition_id = ?",
  );
  const write = db.prepare(
    "INSERT INTO main.typehelm_history_heads (partition_id, head) VALUES (?, ?) ON CONFLICT(partition_id) DO UPDATE SET head=excluded.head",
  );
  const compare = db.prepare("SELECT head = ? AS duplicate, head = ? AS matches FROM main.typehelm_history_heads WHERE partition_id = ?");

  function load(partitionId: string, maxBytes: number) {
    const row = read.get(maxBytes, partitionId);
    if (!row) return null;
    if (Number(row.n) > maxBytes)
      throw new HistoryError("LIMIT_EXCEEDED", "Checkpoint exceeds read limit", { field: "maxCheckpointBytes", actual: Number(row.n), allowed: maxBytes });
    if (!(row.value instanceof Uint8Array)) stale("Expected a checkpoint blob");
    return row.value;
  }

  function commit({ expected, checkpoint, cursor, batch }: CheckpointCommit) {
    durable(db);
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = compare.get(checkpoint, expected ?? new Uint8Array(), cursor.partitionId);
      if (current?.duplicate) {
        db.exec("ROLLBACK");
        return "duplicate" as const;
      }
      if (current ? !expected || !current.matches : expected !== null) {
        db.exec("ROLLBACK");
        return "conflict" as const;
      }
      if (save(batch, cursor) !== undefined)
        throw new HistoryError("INVALID_CHECKPOINT_STORE", "SQLite result writes must finish synchronously and return nothing");
      write.run(cursor.partitionId, checkpoint);
      db.exec("COMMIT");
      return "committed" as const;
    } catch (error) {
      // SQLite may already have rolled back after an I/O error.
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }
  return Object.freeze({ load, commit });
}
