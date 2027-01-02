import { createExecutionJournal, type JournalStorage } from "./journal.js";
import type { ExecutionId } from "./types.js";

export function createMemoryStorage(): JournalStorage {
  const rows = new Map<ExecutionId, string>();
  return {
    async read(id) {
      return rows.get(id) ?? null;
    },
    async all() {
      return [...rows];
    },
    async compareAndSwap(id, expected, next) {
      if ((rows.get(id) ?? null) !== expected) return false;
      if (next === null) rows.delete(id);
      else rows.set(id, next);
      return true;
    },
    close() {},
  };
}

export function createMemoryJournal(clock?: () => number) {
  return createExecutionJournal(createMemoryStorage(), clock);
}
