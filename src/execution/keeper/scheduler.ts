import { duration } from "../../transactions/confirm.js";
import { acquireExecutionOwnership } from "../ownership.js";
import { acquireExecutionReservation } from "../operation-reservation.js";
import { taskMembers, type OwnershipPolicy, type ReservationMembers } from "../ownership-policy.js";
import { ExecutionError } from "../errors.js";
import { orderKeeperTasks } from "./priority.js";
import { requiresSend } from "./recovery.js";
import { runKeeperTask } from "./worker.js";
import type { KeeperBudget, KeeperEvent, KeeperOptions, KeeperTask } from "./types.js";

function count(value: number, min = 1) {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError("Invalid keeper limit");
  return value;
}

/** Poll one bounded wave of work. Each task gets at most one packet and a
 * fixed number of reads. Unused reservations are not carried to a later poll. */
export function createKeeper(input: KeeperOptions): Readonly<{
  // Keep the published declaration stable across changes in literal inference order.
  enqueue: (task: KeeperTask) => Promise<"full" | "added" | "duplicate">;
  poll: (budget: KeeperBudget) => Promise<KeeperEvent[]>;
  start: (budget: KeeperBudget, intervalMs?: number, report?: (events: readonly KeeperEvent[]) => void) => Promise<void>;
  shutdown: () => Promise<void>;
}> {
  return scheduler(input);
}

export function createReservationKeeper(input: KeeperOptions, policy: OwnershipPolicy = {}) {
  const keeper = scheduler(input, structuredClone(policy));
  return Object.freeze({ ...keeper, enqueue: (task: KeeperTask & ReservationMembers) => keeper.enqueue(task) });
}

function scheduler(input: KeeperOptions, policy?: OwnershipPolicy) {
  const { store, workerId, resolve } = input;
  const capacity = count(input.capacity ?? 256);
  const starvationMs = duration(input.starvationMs ?? 30000);
  const limits = { concurrency: count(input.concurrency ?? 4), perMarket: count(input.perMarket ?? 1) };
  const settings = {
    store,
    resolve,
    timeoutMs: duration(input.timeoutMs ?? 30000),
    initialBackoffMs: duration(input.initialBackoffMs ?? 1000),
    maxBackoffMs: duration(input.maxBackoffMs ?? 60000),
    maxFailures: count(input.maxFailures ?? 8),
  };
  if (settings.initialBackoffMs > settings.maxBackoffMs || typeof workerId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(workerId))
    throw new RangeError("Invalid keeper configuration");
  const stop = new AbortController();
  let loop: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  let current: Promise<KeeperEvent[]> | undefined;
  const admissions = new Set<Promise<unknown>>();

  async function wave({ reads, sends }: KeeperBudget) {
    count(reads, 0);
    count(sends, 0);
    const tasks = orderKeeperTasks(store.list(), Date.now(), starvationMs);
    const jobs: Promise<KeeperEvent>[] = [];
    const deferred: KeeperEvent[] = [];
    const markets = new Map<string, number>();
    // Start independently and retain all failures until every lease is released.
    const failures: unknown[] = [];
    try {
      for (const task of tasks) {
        if (stop.signal.aborted || jobs.length >= limits.concurrency) break;
        const market = task.operation.scope;
        const used = markets.get(market) ?? 0;
        const expired = task.expiresAt !== undefined && Date.now() >= task.expiresAt;
        if (used >= limits.perMarket || (task.readLimit > reads && !(expired && !task.bound))) continue;
        if (task.kind !== "read" && !sends && !task.bound && !expired) continue;
        const related = taskMembers(task);
        let owner;
        try {
          owner =
            policy || related.length
              ? await acquireExecutionReservation(store.leases, task.operation, related, workerId, policy)
              : await acquireExecutionOwnership(store.leases, task.operation, workerId);
        } catch (error) {
          if (error instanceof ExecutionError && error.code === "RECOVERY_REQUIRED") {
            deferred.push({ id: task.id, outcome: "deferred" });
            continue;
          }
          throw error;
        }
        if (!owner) continue;
        let handedOff = false;
        try {
          if (stop.signal.aborted) break;
          // Remove expired, never-bound work without allocating RPC capacity.
          // A bound row must still go through its original recovery path.
          if (expired && !owner.existing) {
            if (store.claim(task, owner.lease, limits)) {
              store.finish(task, owner.lease, null);
              jobs.push(Promise.resolve({ id: task.id, outcome: "expired" }));
            }
            continue;
          }
          if (task.readLimit > reads) continue;
          const needsSend = requiresSend(task, owner.existing);
          if (needsSend && !sends) continue;
          if (!store.claim(task, owner.lease, limits)) continue;
          markets.set(market, used + 1);
          reads -= task.readLimit;
          if (needsSend) sends--;
          handedOff = true;
          jobs.push(
            runKeeperTask(settings, task, owner, needsSend, stop.signal).catch((error) => {
              failures.push(error);
              return { id: task.id, outcome: "interrupted" as const };
            }),
          );
        } finally {
          if (!handedOff) owner.release();
        }
      }
    } catch (error) {
      failures.push(error);
    }
    const events = await Promise.all(jobs);
    if (failures.length) throw failures[0];
    return events.concat(deferred);
  }
  function poll(budget: KeeperBudget) {
    stop.signal.throwIfAborted();
    if (current) return current;
    current = wave(budget).finally(() => {
      current = undefined;
    });
    return current;
  }
  async function enqueue(task: KeeperTask) {
    stop.signal.throwIfAborted();
    const admission = store.enqueue(task, capacity);
    admissions.add(admission);
    try {
      return await admission;
    } finally {
      admissions.delete(admission);
    }
  }
  /** Optional single loop for hosts without their own poll timer. Surface
   * storage and reporting failures to the caller instead of spinning. */
  function start(budget: KeeperBudget, intervalMs = 500, report?: (events: readonly KeeperEvent[]) => void) {
    stop.signal.throwIfAborted();
    if (loop) return loop;
    duration(intervalMs);
    const allowance = { ...budget };
    async function run() {
      while (!stop.signal.aborted) {
        const events = await poll(allowance);
        if (stop.signal.aborted) return;
        report?.(events);
        if (stop.signal.aborted) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, intervalMs);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = undefined;
      }
    }
    loop = run().finally(() => {
      loop = undefined;
    });
    return loop;
  }
  async function shutdown() {
    stop.abort();
    wake?.();
    await Promise.allSettled(admissions);
    await Promise.all([current, loop]);
  }
  return Object.freeze({ enqueue, poll, start, shutdown });
}
