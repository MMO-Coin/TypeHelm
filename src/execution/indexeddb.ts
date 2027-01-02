import { createExecutionJournal, type ExecutionJournal, unavailable } from "./journal.js";
import type { ExecutionId } from "./types.js";
import { ExecutionError } from "./errors.js";

type DatabaseEvent = "blocked" | "missing-store" | "upgrade" | "version-change" | "closed";
function connect(factory: IDBFactory, name: string, storeName: string, event?: (value: DatabaseEvent) => void) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    // Opening the current version also tolerates later additive DB upgrades.
    // A missing store in an existing database must never look like empty history.
    const request = factory.open(name);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      event?.("blocked");
      reject();
    };
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = (change) => {
      event?.("upgrade");
      if (blocked || change.oldVersion !== 0) request.transaction!.abort();
      else request.result.createObjectStore(storeName);
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        event?.("version-change");
      };
      db.onclose = () => event?.("closed");
      if (blocked || !db.objectStoreNames.contains(storeName)) {
        db.close();
        if (!blocked) event?.("missing-store");
        reject();
      } else resolve(db);
    };
  });
}

export async function openIndexedRows<Key extends string>(name: string, storeName: string, factory?: IDBFactory, event?: (value: DatabaseEvent) => void) {
  const db = await connect(factory ?? globalThis.indexedDB, name, storeName, event);
  // Never await a digest, wallet or RPC inside an IndexedDB transaction.
  // A successful put can still be followed by a quota abort at commit.
  function transact<T>(mode: IDBTransactionMode, start: (store: IDBObjectStore, finish: (result: T) => void, fail: (error: unknown) => void) => void) {
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode, { durability: "strict" });
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
      start(
        tx.objectStore(storeName),
        (value) => {
          result = value;
        },
        reject,
      );
    });
  }
  function read<T>(id: Key, mode: IDBTransactionMode, apply: (store: IDBObjectStore, raw: string | null) => T) {
    return transact<T>(mode, (store, finish, fail) => {
      const request = store.openCursor(id);
      request.onsuccess = () => {
        const cursor = request.result;
        try {
          if (cursor && typeof cursor.value !== "string") throw new ExecutionError("JOURNAL_CORRUPTED", "Invalid journal row");
          finish(apply(store, cursor ? cursor.value : null));
        } catch (error) {
          fail(error);
          store.transaction.abort();
        }
      };
    });
  }
  return {
    async read(id: Key) {
      return read(id, "readonly", (_, raw) => raw);
    },
    all(): Promise<readonly (readonly [Key, string])[]> {
      return transact("readonly", (store, finish) => {
        const rows: [Key, string][] = [];
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            finish(rows);
            return;
          }
          rows.push([cursor.key as Key, cursor.value]);
          cursor.continue();
        };
      });
    },
    async compareAndSwap(id: Key, expected: string | null, next: string | null) {
      return read(id, "readwrite", (store, raw) => {
        if (raw !== expected) return false;
        if (next === null) store.delete(id);
        else store.put(next, id);
        return true;
      });
    },
    close: () => db.close(),
  };
}

/** Explicit browser opt-in. A failed open must never silently fall back to RAM. */
export async function openIndexedDbJournal(name = "typehelm-execution", factory?: IDBFactory): Promise<ExecutionJournal> {
  try {
    return createExecutionJournal(await openIndexedRows<ExecutionId>(name, "executions", factory));
  } catch {
    unavailable();
  }
}
