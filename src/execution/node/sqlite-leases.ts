import { ExecutionError } from "../errors.js";
import { bindFence, lostOwnership } from "../fencing.js";
import { defaultLeaseDurationMs, reservationDrivers, validateLease, type ExecutionLease, type ExecutionLeaseStore, type LeaseHandle } from "../lease.js";
import { unavailable } from "../journal.js";
import type { BusinessOperationId } from "../operation.js";
import type { OperationStore } from "../operation-store.js";
import { database, sqliteFailure, type SqliteExecutionOptions } from "../sqlite.js";

import { groupPrefix, checkGroup, writeGroup } from "./sqlite-reservations.js";

interface Row {
  worker: string | null;
  generation: number;
  revision: number;
  observed: number;
  expires: number;
}
const stale = Symbol("expired");
function increment(n: number, delta = 1) {
  if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(n + delta)) unavailable();
  return n + delta;
}

/** Dedicated v2 file, or explicit one-way upgrade of a quiescent v1 store.
 * No clock or ownership token supplied by the worker is used for admission. */
export async function openSqliteLeaseStore(path: string, options: SqliteExecutionOptions & { upgrade?: boolean } = {}): Promise<ExecutionLeaseStore> {
  if ((options.upgrade !== undefined && typeof options.upgrade !== "boolean") || (options.upgrade && options.create)) unavailable();
  // FULL WAL commits can hold the writer lock past the journal's short timeout.
  // Wait only inside SQLite, before reading the generation and sampling the clock.
  const db = database(path, { ...options, busyTimeoutMs: options.busyTimeoutMs ?? 5000 }, options.upgrade ? "upgrade" : "lease");
  let closed = false;

  // Take the lock before sampling time. A worker waiting on another writer
  // must not use the timestamp from before it blocked. No await inside.
  function locked<T>(ids: readonly BusinessOperationId[], fn: (rows: (Row | undefined)[], now: number) => T): T {
    if (closed) unavailable();
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const read = db.prepare("SELECT worker,generation,revision,observed,expires FROM execution_leases WHERE id=?");
        const rows = ids.map((id) => read.get(id) as Row | undefined);
        const now = Date.now();
        if (!Number.isSafeInteger(now) || now < 0) unavailable();
        if (rows.some((row) => row && now < row.observed)) lostOwnership();
        const result = fn(rows, now);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      sqliteFailure(error);
    }
  }

  function reserve(primary: BusinessOperationId, ids: BusinessOperationId[], workerId: string, durationMs: number, prefix: string): LeaseHandle | null {
    ids.sort();
    for (const id of ids) validateLease(id, workerId, durationMs);
    const index = ids.indexOf(primary);
    let bound = false;
    const tokens = locked(ids, (rows, now) => {
      if (rows.some((row) => row && row.worker !== null && now < row.expires)) return null;
      bound = checkGroup(db, ids, primary, prefix);
      const expiresAt = increment(now, durationMs);
      const put = db.prepare(`INSERT INTO execution_leases(id,worker,generation,revision,acquired,expires,observed)
         VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
         worker=excluded.worker,generation=excluded.generation,revision=excluded.revision,
         acquired=excluded.acquired,expires=excluded.expires,observed=excluded.observed`);
      return ids.map((operationId, i) => {
        const generation = increment(rows[i]?.generation ?? 0);
        const revision = increment(rows[i]?.revision ?? 0);
        put.run(operationId, workerId, generation, revision, now, expiresAt, now);
        return Object.freeze({ operationId, workerId, generation, acquiredAt: now, expiresAt, revision });
      });
    });
    if (!tokens) return null;
    let leases: readonly ExecutionLease[] = tokens;
    let ended = false;
    function guarded<T>(fn: (now: number) => T): T {
      if (ended) lostOwnership();
      const result = locked(ids, (rows, now) => {
        if (rows.some((row, i) => !row || row.worker !== workerId || row.generation !== leases[i].generation || row.revision !== leases[i].revision))
          return stale;
        const observe = db.prepare("UPDATE execution_leases SET observed=? WHERE id=?");
        for (const [i, row] of rows.entries()) {
          if (row && now > row.observed) observe.run(now, ids[i]);
        }
        if (rows.some((row) => row && now >= row.expires)) return stale;
        if (prefix && checkGroup(db, ids, primary, prefix) !== bound) throw new ExecutionError("JOURNAL_CORRUPTED", "Reservation binding changed");
        return fn(now);
      });
      if (result === stale) {
        ended = true;
        lostOwnership();
      }
      return result;
    }
    function assertCurrent() {
      guarded(() => undefined);
      if (Date.now() >= leases[index].expiresAt) lostOwnership();
    }
    function renew() {
      leases = guarded((now) => {
        const expiresAt = increment(now, durationMs);
        const update = db.prepare("UPDATE execution_leases SET expires=?,revision=? WHERE id=?");
        return leases.map((lease) => {
          const revision = increment(lease.revision);
          update.run(expiresAt, revision, lease.operationId);
          return Object.freeze({ ...lease, expiresAt, revision });
        });
      });
      return leases[index];
    }
    function release() {
      if (ended) return;
      try {
        guarded(() => {
          const clear = db.prepare("UPDATE execution_leases SET worker=NULL,revision=? WHERE id=?");
          for (const lease of leases) clear.run(increment(lease.revision), lease.operationId);
        });
      } finally {
        ended = true;
      }
    }
    const store = bindFence<OperationStore>(
      {
        async read(id) {
          if (id !== primary) lostOwnership();
          return guarded(() => {
            const payload = db.prepare("SELECT payload FROM execution_leases WHERE id=?").get(id)?.payload;
            if (payload === null) return null;
            try {
              if (!(payload instanceof Uint8Array)) throw Error();
              const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(payload);
              if (!value.startsWith(prefix)) throw Error();
              return value.slice(prefix.length);
            } catch {
              throw new ExecutionError("JOURNAL_CORRUPTED", "Invalid leased operation envelope");
            }
          });
        },
        async compareAndSwap(id, expected, next) {
          if (id !== primary) lostOwnership();
          if (typeof next !== "string" || (expected !== null && typeof expected !== "string")) unavailable();
          const changed = guarded(() => writeGroup(db, ids, primary, prefix, expected, next));
          if (changed) bound = true;
          return changed;
        },
        close: release,
      },
      assertCurrent,
    );
    return Object.freeze({
      get lease() {
        return leases[index];
      },
      store,
      assertCurrent,
      renew,
      release,
    });
  }
  const driver: ExecutionLeaseStore = {
    acquire(id, workerId, durationMs = defaultLeaseDurationMs) {
      return reserve(id, [id], workerId, durationMs, "");
    },
    close() {
      if (!closed) {
        db.close();
        closed = true;
      }
    },
  };
  reservationDrivers.set(driver, (operations, workerId, durationMs) =>
    reserve(
      operations[0].operationId,
      operations.map((o) => o.operationId),
      workerId,
      durationMs,
      groupPrefix(operations),
    ),
  );
  return driver;
}
