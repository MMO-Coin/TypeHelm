import { ExecutionError } from "../errors.js";
import { lostOwnership } from "../fencing.js";
import { unavailable } from "../journal.js";
import type { KeeperRecord, KeeperStore, KeeperTask } from "../keeper/types.js";
import type { ExecutionLease } from "../lease.js";
import { deriveBusinessOperationId, snapshotOperation, type BusinessOperationId } from "../operation.js";
import { OperationError } from "../operation-errors.js";
import { database, sqliteFailure, type SqliteExecutionOptions } from "../sqlite.js";
import { openSqliteLeaseStore } from "./sqlite-leases.js";
import { taskMembers, type ReservationMembers } from "../ownership-policy.js";

function descriptor(task: KeeperTask & ReservationMembers) {
  const operation = snapshotOperation(task.operation);
  const { kind, priority = "normal", expiresAt, readLimit = kind === "read" ? 1 : 64 } = task;
  if (
    !["read", "proof", "transaction"].includes(kind) ||
    !["critical", "high", "normal", "background"].includes(priority) ||
    !Number.isSafeInteger(readLimit) ||
    readLimit < 1 ||
    readLimit > 100000 ||
    (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt < 0))
  )
    throw new RangeError("Invalid keeper task");
  const related = taskMembers({ operation, related: task.related });
  if (related.length && kind !== "transaction") throw new RangeError("Expected one transaction for a reservation group");
  return { operation, kind, priority, expiresAt, readLimit, ...(related.length ? { related } : {}) };
}
function encode(task: KeeperTask) {
  const spec = descriptor(task);
  return JSON.stringify(spec, (_, value) => (typeof value === "bigint" ? String(value) : value));
}
function decode(row: Record<string, unknown>): KeeperRecord {
  try {
    const spec = JSON.parse(String(row.descriptor));
    spec.operation.nonce = BigInt(spec.operation.nonce);
    if (spec.related !== undefined) for (const member of spec.related) member.nonce = BigInt(member.nonce);
    const item = descriptor(spec);
    if (
      encode(item) !== row.descriptor ||
      row.market !== item.operation.scope ||
      typeof row.id !== "string" ||
      !/^op:v1:[a-f0-9]{64}$/.test(row.id) ||
      typeof row.token !== "string" ||
      ![row.since, row.due, row.failures].every(Number.isSafeInteger)
    )
      throw Error();
    return Object.freeze({
      ...item,
      id: row.id as BusinessOperationId,
      token: row.token,
      phase: row.phase as KeeperRecord["phase"],
      since: Number(row.since),
      due: Number(row.due),
      failures: Number(row.failures),
      bound: row.bound === 1,
    });
  } catch {
    throw new ExecutionError("JOURNAL_CORRUPTED", "Invalid keeper task record");
  }
}

// A crashed worker leaves the task in place. Only the matching live lease
// generation occupies a concurrency slot. Lease expiry frees the slot alone.
const active = `FROM keeper_tasks t JOIN execution_leases l ON t.id=l.id
 WHERE t.generation=l.generation AND l.worker IS NOT NULL AND l.expires>?`;

export async function openSqliteKeeperStore(path: string, options: SqliteExecutionOptions & { upgrade?: boolean } = {}): Promise<KeeperStore> {
  if ((options.upgrade !== undefined && typeof options.upgrade !== "boolean") || (options.create && options.upgrade)) unavailable();
  const db = database(path, options, options.upgrade ? "keeper-upgrade" : "keeper");
  let closed = false;
  function use<T>(fn: () => T) {
    if (closed) unavailable();
    try {
      return fn();
    } catch (error) {
      sqliteFailure(error);
    }
  }
  function write<T>(fn: (now: number) => T) {
    return use(() => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const now = Date.now();
        if (!Number.isSafeInteger(now) || now < 0) unavailable();
        const result = fn(now);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }
  function check(task: KeeperRecord, lease: ExecutionLease, now: number) {
    if (
      task.id !== lease.operationId ||
      !db
        .prepare(`SELECT 1 FROM execution_leases WHERE id=? AND worker=? AND generation=? AND revision=? AND expires>? AND observed<=?`)
        .get(task.id, lease.workerId, lease.generation, lease.revision, now, now)
    )
      lostOwnership();
  }
  const leases = await openSqliteLeaseStore(path, { busyTimeoutMs: options.busyTimeoutMs }).catch((error) => {
    db.close();
    throw error;
  });
  return {
    leases,
    async enqueue(task, capacity) {
      if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("Invalid keeper capacity");
      const item = descriptor(task);
      const raw = encode(item);
      const id = await deriveBusinessOperationId(item.operation);
      const result = write((now) => {
        const saved = db.prepare("SELECT descriptor FROM keeper_tasks WHERE id=?").get(id);
        if (saved) return saved.descriptor === raw ? "duplicate" : "conflict";
        if (Number(db.prepare("SELECT COUNT(*) AS count FROM keeper_tasks").get()!.count) >= capacity) return "full";
        db.prepare(`INSERT INTO keeper_tasks(id,market,descriptor,token,phase,since,due,failures) VALUES (?,?,?,?,'queued',?,?,0)`).run(
          id,
          item.operation.scope,
          raw,
          crypto.randomUUID(),
          now,
          now,
        );
        return "added";
      });
      if (result === "conflict") throw new OperationError("OPERATION_MISMATCH", "Conflicting keeper task");
      return result;
    },
    list() {
      return use(() =>
        db.prepare(`SELECT t.*,l.payload IS NOT NULL AS bound FROM keeper_tasks t LEFT JOIN execution_leases l ON t.id=l.id ORDER BY t.id`).all().map(decode),
      );
    },
    claim(task, lease, limits) {
      return write((now) => {
        check(task, lease, now);
        const counts = db.prepare(`SELECT COUNT(*) AS total,COUNT(*) FILTER(WHERE t.market=?) AS market ${active}`).get(task.operation.scope, now)!;
        if (Number(counts.total) >= limits.concurrency || Number(counts.market) >= limits.perMarket) return false;
        return (
          db
            .prepare(`UPDATE keeper_tasks SET phase='running',generation=? WHERE id=? AND token=? AND due<=? AND phase!='paused' AND descriptor=?`)
            .run(lease.generation, task.id, task.token, now, encode(task)).changes === 1
        );
      });
    },
    finish(task, lease, update) {
      write((now) => {
        check(task, lease, now);
        const where = "WHERE id=? AND token=? AND generation=?";
        const key = [task.id, task.token, lease.generation] as const;
        const result =
          update === null
            ? db.prepare("DELETE FROM keeper_tasks " + where).run(...key)
            : db
                .prepare("UPDATE keeper_tasks SET phase=?,since=?,due=?,failures=?,token=?,generation=NULL " + where)
                .run(update.phase, update.since, update.due, update.failures, crypto.randomUUID(), ...key);
        if (result.changes !== 1) lostOwnership();
      });
    },
    retryPaused(id) {
      return write(
        (now) =>
          db
            .prepare("UPDATE keeper_tasks SET phase='queued',since=?,due=?,failures=0,token=? WHERE id=? AND phase='paused'")
            .run(now, now, crypto.randomUUID(), id).changes === 1,
      );
    },
    close() {
      if (!closed) {
        closed = true;
        leases.close();
        db.close();
      }
    },
  };
}
