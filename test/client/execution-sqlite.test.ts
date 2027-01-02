import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished } from "vitest";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { defaultRetention } from "../../src/execution/retention.js";
import { openSqliteJournal, openSqliteStorage, openSqliteOperationStore } from "../../src/execution/sqlite.js";
import { createTransactionCoordinator, resumeTransactionExecution } from "../../src/execution/transaction-coordinator.js";
import type { ExecutionId } from "../../src/execution/types.js";
import { payment, refund } from "../fixtures/production/operations.js";
import { append, example, submitting } from "../execution-journal.js";
import { transactionExample } from "../transaction-execution.js";

const samples: { executionId: ExecutionId; raw: string; action: string; status: string; revision: number; version: number }[] = JSON.parse(
  readFileSync(new URL("../fixtures/production/journal-v1.json", import.meta.url), "utf8"),
);
const unavailable = { code: "JOURNAL_UNAVAILABLE" };
const corrupt = { code: "JOURNAL_CORRUPTED" };
const pressure = { ...defaultRetention, maxSettled: 0 };
function temporary() {
  const dir = mkdtempSync(join(tmpdir(), "typehelm-sqlite-"));
  const file = join(dir, "state.sqlite");
  const handles: { close(): void }[] = [];
  onTestFinished(() => {
    for (const handle of handles.reverse()) handle.close();
    rmSync(dir, { force: true, recursive: true });
  });
  function track<T extends { close(): void }>(handle: T) {
    handles.push(handle);
    return handle;
  }
  return { file, track };
}

describe("SQLite execution storage", () => {
  it("replays all archived rows without a format conversion", async () => {
    const { file, track } = temporary();
    const storage = track(await openSqliteStorage(file, { create: true }));
    for (const { executionId, raw } of samples) expect(await storage.compareAndSwap(executionId, null, raw)).toBe(true);
    storage.close();
    const journal = track(await openSqliteJournal(file));
    const reader = track(await openSqliteStorage(file));
    expect(await journal.list()).toHaveLength(17);
    for (const { executionId, raw, action, status, revision, version } of samples) {
      expect(await reader.read(executionId)).toBe(raw);
      expect(await journal.recover(executionId)).toMatchObject({ action, entry: { state: { status, revision, version } } });
    }
    expect(await journal.prune(pressure)).toBeGreaterThan(0);
    for (const item of samples.filter((r) => ["submitting", "disputed", "confirmed", "unknown"].includes(r.status)))
      expect(await reader.read(item.executionId)).toBe(item.raw);
  });

  it("fences competing writers, including after pruning and reusing an ID", async () => {
    const { file, track } = temporary();
    const a = track(await openSqliteJournal(file, { create: true }));
    const b = track(await openSqliteJournal(file));
    const { intent, attempt, executionId } = await example();
    const old = await a.begin(intent, attempt);
    const active = { code: "EXECUTION_ALREADY_ACTIVE" };
    await expect(b.begin(intent, attempt)).rejects.toMatchObject(active);
    await append((await b.recover(executionId))!, { status: "cancelled" });
    expect(await b.prune(pressure)).toBe(1);
    const fresh = await b.begin(intent, attempt);
    await expect(append(old, { status: "planned" })).rejects.toMatchObject(active);
    await submitting(fresh);
    expect((await a.recover(executionId))?.action).toBe("reconcile");
  });

  it("commits once across independent processes exiting without close", async () => {
    const { file, track } = temporary();
    const observer = track(await openSqliteJournal(file, { create: true }));
    const sample = samples.find((r) => r.status === "submitting")!;
    const worker = `
    import {openSqliteStorage} from "./dist/execution/sqlite.js";
    const [file,id,raw]=process.argv.slice(1);
    const store=await openSqliteStorage(file,{busyTimeoutMs:3000});
    const won=await store.compareAndSwap(id,null,raw);
    process.stdout.write(won?"won":"lost",()=>process.exit(0));`;
    const run = async () => (await promisify(execFile)(process.execPath, ["--input-type=module", "-e", worker, file, sample.executionId, sample.raw])).stdout;
    expect((await Promise.all([run(), run()])).sort()).toEqual(["lost", "won"]);
    expect(await observer.recover(sample.executionId)).toMatchObject({ action: "reconcile" });
    observer.close();
    expect(await track(await openSqliteStorage(file)).read(sample.executionId)).toBe(sample.raw);
  }, 15000);

  it("reports lock contention as unavailable and preserves the prior row on rollback", async () => {
    const { file, track } = temporary();
    const store = track(await openSqliteStorage(file, { create: true, busyTimeoutMs: 0 }));
    const { executionId, raw } = samples[0];
    await store.compareAndSwap(executionId, null, raw);
    const lock = track(new DatabaseSync(file));
    lock.exec("BEGIN IMMEDIATE; DELETE FROM executions");
    expect(await store.read(executionId)).toBe(raw);
    await expect(store.compareAndSwap(executionId, raw, null)).rejects.toMatchObject(unavailable);
    lock.exec("ROLLBACK");
    expect(await store.compareAndSwap(executionId, raw + " ", null)).toBe(false);
    expect(await store.compareAndSwap(executionId, raw, null)).toBe(true);
    expect(await store.read(executionId)).toBeNull();
  });

  it("rejects missing or nonpersistent paths, invalid timeouts, accidental recreation and closed connections", async () => {
    const { file, track } = temporary();
    await expect(openSqliteJournal(file)).rejects.toMatchObject(unavailable);
    for (const path of ["", "  ", ":memory:", "file::memory:?cache=shared", file + "\0"])
      await expect(openSqliteStorage(path, { create: true })).rejects.toMatchObject(unavailable);
    for (const busyTimeoutMs of [-1, 1.5, 5001, NaN]) await expect(openSqliteStorage(file, { create: true, busyTimeoutMs })).rejects.toMatchObject(unavailable);
    expect(existsSync(file)).toBe(false);
    const store = track(await openSqliteStorage(file, { create: true }));
    if (process.platform !== "win32") expect(statSync(file).mode & 0o077).toBe(0);
    await expect(openSqliteStorage(file, { create: true })).rejects.toMatchObject(unavailable);
    store.close();
    store.close();
    await expect(store.all()).rejects.toMatchObject(unavailable);
    await expect(store.read(samples[0].executionId)).rejects.toMatchObject(unavailable);
    await expect(store.compareAndSwap(samples[0].executionId, null, samples[0].raw)).rejects.toMatchObject(unavailable);
  });

  it.each(["foreign", "newer", "missing table", "extra trigger", "garbage", "empty"])("refuses a %s database without reinitialization", async (mode) => {
    const { file } = temporary();
    if (mode === "garbage" || mode === "empty") writeFileSync(file, mode === "empty" ? "" : "unreadable file");
    else {
      if (mode !== "foreign") (await openSqliteStorage(file, { create: true })).close();
      const db = new DatabaseSync(file);
      try {
        db.exec(
          mode === "foreign"
            ? "CREATE TABLE unrelated(x)"
            : mode === "newer"
              ? "PRAGMA user_version=2"
              : mode === "missing table"
                ? "DROP TABLE operations"
                : "CREATE TRIGGER lose AFTER INSERT ON executions BEGIN DELETE FROM executions; END",
        );
      } finally {
        db.close();
      }
    }
    const before = readFileSync(file);
    await expect(openSqliteOperationStore(file)).rejects.toMatchObject(corrupt);
    expect(readFileSync(file)).toEqual(before);
  });

  it("surfaces damaged journal and envelope data without freeing either key", async () => {
    const { file, track } = temporary();
    const { executionId, raw } = samples[0];
    const storage = track(await openSqliteStorage(file, { create: true }));
    const view = track(await openSqliteJournal(file));
    await storage.compareAndSwap(executionId, null, raw + "\0");
    await expect(view.recover(executionId)).rejects.toMatchObject(corrupt);
    await expect(view.list()).rejects.toMatchObject(corrupt);
    expect(await storage.compareAndSwap(executionId, null, raw)).toBe(false);
    const store = track(await openSqliteOperationStore(file));
    const journal = await createOperationJournal(store, refund);
    await store.compareAndSwap(journal.operationId, null, "bad checksum");
    await expect(journal.lookup()).rejects.toMatchObject(corrupt);
    await expect(store.compareAndSwap(journal.operationId, "bad checksum", null as never)).rejects.toMatchObject(unavailable);
    expect(await store.read(journal.operationId)).toBe("bad checksum");
  });

  it("retains a pruned operation binding and keeps standalone journal entries separate", async () => {
    const { file, track } = temporary();
    const store = track(await openSqliteOperationStore(file, { create: true }));
    const view = await createOperationJournal(store, refund);
    const { intent, attempt } = await payment(view.operationId);
    await append(await view.begin(intent, attempt), { status: "cancelled" });
    const standalone = track(await openSqliteJournal(file));
    expect(await standalone.list()).toEqual([]);
    await standalone.begin(intent, attempt);
    expect(await view.prune(pressure)).toBe(1);
    view.close();
    expect(await store.read(view.operationId)).not.toBeNull();
    store.close();
    const next = await createOperationJournal(track(await openSqliteOperationStore(file)), refund);
    expect(await next.lookup()).toEqual({ executionId: attempt.executionId, status: "pruned" });
    await expect(next.begin(intent, attempt)).rejects.toMatchObject({ code: "OPERATION_ALREADY_BOUND" });
    expect(await standalone.list()).toHaveLength(1);
  });

  it.each([0, 1] as const)("recovers a v%i approval and unresolved delivery without submitting twice", async (version) => {
    const { file, track } = temporary();
    const { options, methods, control, approve } = await transactionExample(version);
    const open = async (create = false) => ({
      ...options,
      store: track(await openSqliteOperationStore(file, { create })),
      submission: { ...options.submission, maxAttempts: 1 },
    });
    const first = await open(true);
    const c = await createTransactionCoordinator(first);
    await c.prepareExecution();
    first.store.close();
    const second = await open();
    const resumed = await resumeTransactionExecution(second, c.executionId);
    expect(resumed.status).toBe("ready");
    expect(resumed.entry.state.attempt).toBe(1);
    control.hide = true;
    expect(await resumed.execute(approve)).toBe("pending");
    second.store.close();
    const third = await open();
    await expect(resumeTransactionExecution({ ...third, request: { ...third.request, commitment: "finalized" } }, c.executionId)).rejects.toMatchObject({
      code: "OPERATION_MISMATCH",
    });
    const recovered = await resumeTransactionExecution(third, c.executionId);
    expect(recovered.status).toBe("pending");
    control.hide = false;
    expect(await recovered.execute(approve)).toBe("completed");
    expect(methods.sendTransaction).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledOnce();
  });
});
