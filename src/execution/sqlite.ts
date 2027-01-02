import { closeSync, lstatSync, openSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ExecutionError } from "./errors.js";
import { createExecutionJournal, unavailable, type ExecutionJournal, type JournalStorage } from "./journal.js";
import type { BusinessOperationId } from "./operation.js";
import type { OperationStore } from "./operation-store.js";
import type { ExecutionId } from "./types.js";

export interface SqliteExecutionOptions {
  /** Only for the first open. Fails if the file already exists. */
  readonly create?: boolean;
  /** Maximum synchronous wait for a SQLite lock, in milliseconds. */
  readonly busyTimeoutMs?: number;
}

const applicationId = 0x54484558; // THEX
const version = 1;
const schema = {
  executions: "CREATE TABLE executions (id TEXT PRIMARY KEY, payload BLOB NOT NULL) STRICT, WITHOUT ROWID",
  operations: "CREATE TABLE operations (id TEXT PRIMARY KEY, payload BLOB NOT NULL) STRICT, WITHOUT ROWID",
};
// The leased schema replaces the unguarded operations table. A connection
// opened by a v1 driver before migration cannot write around a lease.
const owned = `CREATE TABLE execution_leases (
  id TEXT PRIMARY KEY, payload BLOB, worker TEXT, generation INTEGER NOT NULL,
  acquired INTEGER NOT NULL, expires INTEGER NOT NULL, revision INTEGER NOT NULL, observed INTEGER NOT NULL,
  CHECK (generation >= 0 AND revision >= generation AND acquired >= 0 AND observed >= acquired AND expires >= acquired)
) STRICT, WITHOUT ROWID`;
const tasks = `CREATE TABLE keeper_tasks (
  id TEXT PRIMARY KEY, market TEXT NOT NULL, descriptor TEXT NOT NULL, token TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('queued','running','pending','paused')),
  since INTEGER NOT NULL, due INTEGER NOT NULL, failures INTEGER NOT NULL, generation INTEGER,
  CHECK (since >= 0 AND due >= 0 AND failures >= 0 AND (phase='running')=(generation IS NOT NULL))
) STRICT, WITHOUT ROWID`;
type Table = keyof typeof schema;

function corrupt(): never {
  throw new ExecutionError("JOURNAL_CORRUPTED", "Invalid SQLite execution database");
}
export function sqliteFailure(error: unknown): never {
  if (error instanceof ExecutionError) throw error;
  // The low byte of a SQLite extended result is the primary result code.
  const code = (error as { errcode?: number })?.errcode;
  if (code !== undefined && ((code & 255) === 11 || (code & 255) === 26)) corrupt();
  unavailable();
}

export function database(path: string, options: SqliteExecutionOptions, mode: "executions" | "operations" | "lease" | "upgrade" | "keeper" | "keeper-upgrade") {
  let db: DatabaseSync | undefined;
  try {
    const { create = false, busyTimeoutMs = 250 } = options;
    if (
      typeof path !== "string" ||
      !path.trim() ||
      path.includes("\0") ||
      path === ":memory:" ||
      /^file:/i.test(path) ||
      typeof create !== "boolean" ||
      !Number.isInteger(busyTimeoutMs) ||
      busyTimeoutMs < 0 ||
      busyTimeoutMs > 5000
    )
      unavailable();
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (!sqlite) unavailable();
    const file = resolve(path);
    // Never turn missing recovery evidence into an empty journal.
    if (create) closeSync(openSync(file, "wx", 0o600));
    else if (!lstatSync(file).isFile()) unavailable();
    db = new sqlite.DatabaseSync(file);
    db.exec(`PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA synchronous=FULL`);
    if (create) {
      const initial = mode === "keeper" ? 3 : mode === "lease" ? 2 : version;
      db.exec(`BEGIN IMMEDIATE;
       PRAGMA application_id=${applicationId};
       PRAGMA user_version=${initial};
       ${schema.executions};
       ${initial === 1 ? schema.operations : owned};
       ${initial === 3 ? tasks + ";" : ""}
       COMMIT`);
    }
    const storedVersion = db.prepare("PRAGMA user_version").get()?.user_version;
    if (
      db.prepare("PRAGMA application_id").get()?.application_id !== applicationId ||
      (storedVersion !== version && storedVersion !== 2 && storedVersion !== 3)
    )
      corrupt();
    const objects = db.prepare("SELECT sql FROM sqlite_schema ORDER BY name").all();
    const expected =
      storedVersion === 3 ? [owned, schema.executions, tasks] : storedVersion === 2 ? [owned, schema.executions] : [schema.executions, schema.operations];
    if (
      objects.length !== expected.length ||
      expected.some((sql, i) => objects[i].sql !== sql) ||
      db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok"
    )
      corrupt();
    if (
      (mode === "operations" && storedVersion !== version) ||
      (mode === "lease" && storedVersion === version) ||
      (mode === "keeper" && storedVersion !== 3) ||
      (mode === "keeper-upgrade" && storedVersion === version)
    )
      unavailable();
    if (db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal" || db.prepare("PRAGMA synchronous").get()?.synchronous !== 2) unavailable();
    if (mode === "upgrade" && storedVersion === version) {
      db.exec(`BEGIN IMMEDIATE;
        ${owned};
        INSERT INTO execution_leases SELECT id,payload,NULL,0,0,0,0,0 FROM operations;
        DROP TABLE operations;
        PRAGMA user_version=2;
        COMMIT`);
    }
    if (mode === "keeper-upgrade" && storedVersion === 2) {
      db.exec(`BEGIN IMMEDIATE; ${tasks}; PRAGMA user_version=3; COMMIT`);
    }
    return db;
  } catch (error) {
    // Closing also rolls back any interrupted schema initialization.
    db?.close();
    sqliteFailure(error);
  }
}

// Keep the existing checksummed strings opaque. BLOB equality compares the
// entire prior row, including its instance, without text collation or coercion.
function rows<Key extends string>(path: string, options: SqliteExecutionOptions, table: Table) {
  const db = database(path, options, table);
  let closed = false;
  function use<T>(fn: () => T) {
    if (closed) unavailable();
    try {
      return fn();
    } catch (error) {
      sqliteFailure(error);
    }
  }
  const keyPattern = table === "executions" ? /^exec:v1:[0-9a-f]{64}$/ : /^op:v1:[0-9a-f]{64}$/;
  function key(id: unknown): Key {
    if (typeof id !== "string" || !keyPattern.test(id)) corrupt();
    return id as Key;
  }
  function decode(payload: unknown) {
    if (!(payload instanceof Uint8Array)) corrupt();
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(payload);
    } catch {
      corrupt();
    }
  }
  function encode(value: string) {
    if (typeof value !== "string") unavailable();
    return Buffer.from(value, "utf8");
  }
  return {
    async read(id: Key) {
      return use(() => {
        const row = db.prepare(`SELECT payload FROM ${table} WHERE id=?`).get(key(id));
        return row ? decode(row.payload) : null;
      });
    },
    async all() {
      return use(() =>
        db
          .prepare(`SELECT id,payload FROM ${table} ORDER BY id`)
          .all()
          .map((row) => [key(row.id), decode(row.payload)] as const),
      );
    },
    async compareAndSwap(id: Key, expected: string | null, next: string | null) {
      // Each write is one implicit transaction. No read/modify/write gap,
      // and no lock is held while an application awaits a wallet or RPC.
      return use(() => {
        key(id);
        if (expected === null) {
          if (next === null) return !db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(id);
          return db.prepare(`INSERT INTO ${table} (id,payload) VALUES (?,?) ON CONFLICT(id) DO NOTHING`).run(id, encode(next)).changes === 1;
        }
        if (next === null) return db.prepare(`DELETE FROM ${table} WHERE id=? AND payload=?`).run(id, encode(expected)).changes === 1;
        return db.prepare(`UPDATE ${table} SET payload=? WHERE id=? AND payload=?`).run(encode(next), id, encode(expected)).changes === 1;
      });
    },
    close() {
      if (!closed) {
        use(() => db.close());
        closed = true;
      }
    },
  };
}

/** Node only. Raw schema-1 journal rows, separate from business-operation bindings. */
export async function openSqliteStorage(path: string, options: SqliteExecutionOptions = {}): Promise<JournalStorage> {
  return rows<ExecutionId>(path, options, "executions");
}
export async function openSqliteJournal(path: string, options: SqliteExecutionOptions = {}): Promise<ExecutionJournal> {
  return createExecutionJournal(await openSqliteStorage(path, options));
}

/** One complete envelope per operation. Pruning retains the binding. */
export async function openSqliteOperationStore(path: string, options: SqliteExecutionOptions = {}): Promise<OperationStore> {
  const store = rows<BusinessOperationId>(path, options, "operations");
  return {
    read: store.read,
    close: store.close,
    async compareAndSwap(id, expected, next) {
      if (typeof next !== "string") unavailable();
      return store.compareAndSwap(id, expected, next);
    },
  };
}
