import type { KeeperPriority, KeeperRecord } from "./types.js";
const rank: Record<KeeperPriority, number> = { critical: 0, high: 1, normal: 2, background: 3 };

/** An eligible job earns a FIFO turn after a bounded wait. A retry starts
 * a new wait, so one failing RPC cannot monopolize the oldest position. */
export function orderKeeperTasks(records: readonly KeeperRecord[], now: number, starvationMs: number) {
  function score(row: KeeperRecord) {
    if (now - row.since >= starvationMs) return -1;
    if (row.phase === "pending" || row.phase === "running") return 0;
    if (row.expiresAt !== undefined && row.expiresAt - now <= starvationMs) return 1;
    return rank[row.priority] + 1;
  }
  return records
    .filter((r) => r.phase !== "paused" && r.due <= now)
    .sort((a, b) => {
      const order = score(a) - score(b);
      if (order) return order;
      if (score(a) !== -1) {
        const deadline = (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity);
        if (deadline) return deadline;
      }
      return a.since - b.since || a.id.localeCompare(b.id);
    });
}
