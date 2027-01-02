import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { describe, it, expect, vi } from "vitest";
import { openIndexedDbJournal } from "../../src/execution/indexeddb.js";
import { append, example, prepare, receipt, sig, submitting } from "../execution-journal.js";
import { key } from "../proof-f2.js";

const name = "test-operations";
const unavailable = { code: "JOURNAL_UNAVAILABLE" };

function open(factory: IDBFactory, version?: number) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, version);
    request.onupgradeneeded = () => request.result.createObjectStore("additional-store");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

describe("IndexedDB journal", () => {
  it.each([0, 1] as const)("recovers a v%i packet after losing the submission reply and preserves it across a DB upgrade", async (version) => {
    const factory = new IDBFactory();
    const { intent, attempt, executionId } = await example("transfer", version);
    const first = await openIndexedDbJournal(name, factory);
    const live = await first.begin(intent, attempt, key(66));
    await submitting(live);
    first.close();
    const second = await openIndexedDbJournal(name, factory);
    const recovered = (await second.recover(executionId))!;
    expect(recovered.entry).toEqual(live.entry);
    expect(recovered.action).toBe("reconcile");
    expect(recovered.entry.state.signature).toBe(sig);
    await expect(append(recovered, { status: "submitting" })).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
    await append(recovered, { status: "unknown" });
    const upgraded = await open(factory, 2);
    upgraded.close();
    await expect(second.list()).rejects.toMatchObject(unavailable);
    const third = await openIndexedDbJournal(name, factory);
    const pending = (await third.recover(executionId))!;
    expect(pending.entry).toEqual(recovered.entry);
    await append(pending, { status: "reconciling" });
    await append(pending, { status: "confirmed", receipt: { ...receipt, version } }, { confirmedCursor: 22n });
    expect(pending.action).toBe("verify-receipt");
    third.close();
    const fourth = await openIndexedDbJournal(name, factory);
    expect(await fourth.list()).toEqual([pending.entry]);
    fourth.close();
  });

  it("allows only one live creator and one commit per revision across tabs", async () => {
    const factory = new IDBFactory();
    const { intent, attempt, executionId } = await example();
    const tabs = await Promise.all([openIndexedDbJournal(name, factory), openIndexedDbJournal(name, factory)]);
    const begins = await Promise.allSettled(tabs.map((tab) => tab.begin(intent, attempt)));
    expect(begins.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(begins.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "EXECUTION_ALREADY_ACTIVE" } });
    const winner = begins.find((result) => result.status === "fulfilled")!;
    await submitting(winner.value);
    const [one, two] = await Promise.all(tabs.map((tab) => tab.recover(executionId)));
    const race = await Promise.allSettled([append(one!, { status: "unknown" }), append(two!, { status: "disputed" })]);
    expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(race.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "EXECUTION_ALREADY_ACTIVE" } });
    await expect(append(winner.value, { status: "submitted" })).rejects.toMatchObject({ code: "EXECUTION_ALREADY_ACTIVE" });
    expect((await tabs[1].list())[0].state.revision).toBe(6);
    tabs.forEach((tab) => tab.close());
  });

  it("waits for commit and rejects an abort after a successful put", async () => {
    const factory = new IDBFactory();
    const { intent, attempt, executionId } = await example();
    const journal = await openIndexedDbJournal(name, factory);
    const live = await journal.begin(intent, attempt);
    await prepare(live);
    const put = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(function (this: IDBObjectStore, value, key) {
      const request = put.call(this, value, key);
      request.onsuccess = () => this.transaction.abort();
      return request;
    });
    try {
      await expect(append(live, { status: "awaiting-signatures" })).rejects.toMatchObject(unavailable);
    } finally {
      spy.mockRestore();
    }
    journal.close();
    const reopened = await openIndexedDbJournal(name, factory);
    expect((await reopened.recover(executionId))?.entry.state.status).toBe("prepared");
    reopened.close();
  });

  it("does not overwrite damaged entries or fall back to empty memory on storage denial", async () => {
    const factory = new IDBFactory();
    const { intent, attempt, executionId } = await example();
    const first = await openIndexedDbJournal(name, factory);
    const db = await open(factory);
    const tx = db.transaction("executions", "readwrite");
    tx.objectStore("executions").put(null, executionId);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    await expect(first.recover(executionId)).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
    await expect(first.begin(intent, attempt)).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
    await expect(first.list()).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
    first.close();
    const denied = new IDBFactory();
    vi.spyOn(denied, "open").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    await expect(openIndexedDbJournal(name, denied)).rejects.toMatchObject(unavailable);
    const incompatible = new IDBFactory();
    (await open(incompatible)).close();
    await expect(openIndexedDbJournal(name, incompatible)).rejects.toMatchObject(unavailable);
  });
});
