import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createOperationJournal, deriveBusinessOperationId } from "../../src/execution.js";
import {
  acquireExecutionReservation as reserve,
  acquireExecutionOwnership,
  applyExecutionMigration,
  inspectExecutionMigration,
  migrationReport,
  createReservationKeeper,
} from "../../src/execution/node.js";
import { refund, payment } from "../fixtures/production/operations.js";
import { leaseFile, operationId, lost } from "../execution-lease.js";
import { budget, keeperFixture, paymentJob } from "../keeper.js";
import { key } from "../proof-f2.js";

const other = { ...refund, scope: key(6), nonce: 1n };
const third = { ...refund, nonce: 2n };
const policy = { durationMs: 100, heartbeatMs: 30 };

it("rejects duplicate obligations, mixed clusters and non-atomic lease drivers before acquisition", async () => {
  const acquire = vi.fn(() => null);
  const db = { acquire, close() {} };
  for (const related of [[refund], [other, { ...other, beneficiary: key(5) }], [{ ...other, genesisHash: key(56) }], Array(64).fill(other)]) {
    await expect(reserve(db, refund, related, "worker")).rejects.toThrow(RangeError);
  }
  await expect(reserve(db, refund, [other], "worker")).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
  expect(acquire).not.toHaveBeenCalled();
});
it("defers overlapping routes without a partial write and allows disjoint work", async () => {
  const { path, open, track } = leaseFile();
  const a = await open(true),
    b = await open();
  const reader = track(new DatabaseSync(path, { readOnly: true }));
  const owner = (await reserve(a, refund, [other], "wallet"))!;
  const before = reader.prepare("SELECT * FROM execution_leases ORDER BY id").all();
  expect(before).toHaveLength(2);
  expect(await reserve(b, third, [other], "keeper")).toBeNull();
  expect(await acquireExecutionOwnership(b, other, "keeper")).toBeNull();
  expect(reader.prepare("SELECT * FROM execution_leases ORDER BY id").all()).toEqual(before);
  const peer = await reserve(b, third, [], "recovery");
  expect(peer).toBeTruthy();
  peer?.release();
  owner.release();
  (await reserve(b, other, [refund], "keeper"))!.release();
});
it("renews and releases every member together and rejects a stale worker with a reused name", async () => {
  const { path, open, track } = leaseFile();
  const a = await open(true),
    b = await open();
  vi.useFakeTimers({ now: 100, toFake: ["Date", "setInterval", "clearInterval"] });
  const owner = (await reserve(a, refund, [other], "same", policy))!;
  vi.advanceTimersByTime(90);
  const reader = track(new DatabaseSync(path, { readOnly: true }));
  const rows = () => reader.prepare("SELECT worker,expires,revision FROM execution_leases").all();
  expect(rows()).toEqual(Array(2).fill({ worker: "same", expires: 290, revision: 4 }));
  expect(owner.lease.revision).toBe(4);
  vi.setSystemTime(290);
  const next = (await reserve(b, other, [refund], "same", policy))!;
  await expect(owner.store.compareAndSwap(operationId, null, "stale")).rejects.toMatchObject(lost);
  expect(owner.signal.aborted).toBe(true);
  owner.release();
  next.assertCurrent();
  next.release();
  expect(rows().every((row) => row.worker === null)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});
it("pins all IDs and beneficiaries on first journal write and recovers only the original set", async () => {
  const { open } = leaseFile();
  const a = await open(true);
  const row = { ...other };
  const pending = reserve(a, refund, [row, third], "wallet");
  row.nonce++;
  const owner = (await pending)!;
  expect(owner.bindings).toHaveLength(3);
  await expect(createOperationJournal(owner.store, { ...refund, beneficiary: key(50) })).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
  const journal = await createOperationJournal(owner.store, refund);
  const { intent, attempt } = await payment(operationId);
  await journal.begin(intent, attempt);
  owner.release();
  a.close();
  const b = await open();
  for (const members of [[], [other], [other, { ...third, beneficiary: key(7) }], [other, row]]) {
    await expect(reserve(b, refund, members, "changed")).rejects.toMatchObject(lost);
  }
  await expect(reserve(b, other, [refund, third], "changed")).rejects.toMatchObject(lost);
  await expect(acquireExecutionOwnership(b, third, "partial")).rejects.toMatchObject(lost);
  const reopened = (await reserve(b, refund, [third, other], "recovery"))!;
  expect(reopened.action).toBe("fresh-approval");
  expect(reopened.existing?.executionId).toBe(attempt.executionId);
  reopened.release();
});
it("rolls back the primary journal write if a secondary marker cannot be committed", async () => {
  const { path, open, track } = leaseFile();
  const leases = await open(true);
  const owner = (await reserve(leases, refund, [other, third], "wallet"))!;
  const db = track(new DatabaseSync(path));
  const id = await deriveBusinessOperationId(third);
  db.exec(`CREATE TRIGGER stop_member BEFORE UPDATE OF payload ON execution_leases
    WHEN NEW.id='${id}' BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  const journal = await createOperationJournal(owner.store, refund);
  const { intent, attempt } = await payment(operationId);
  await expect(journal.begin(intent, attempt)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
  expect(db.prepare("SELECT id FROM execution_leases WHERE payload IS NOT NULL").all()).toEqual([]);
  expect(owner.signal.aborted).toBe(true);
});

it("stops the whole reservation when the secondary generation changes", async () => {
  const { path, open, track } = leaseFile();
  const leases = await open(true);
  const owner = (await reserve(leases, refund, [other], "wallet"))!;
  const db = track(new DatabaseSync(path));
  db.prepare("UPDATE execution_leases SET generation=generation+1,revision=revision+1 WHERE id=?").run(await deriveBusinessOperationId(other));
  expect(() => owner.assertCurrent()).toThrow(expect.objectContaining(lost));
  await expect(owner.store.compareAndSwap(operationId, null, "stale")).rejects.toMatchObject(lost);
  expect(owner.signal.aborted).toBe(true);
});

it("applies legacy holds to secondary operations before taking any lease", async () => {
  const { path, open, track } = leaseFile();
  const db = await open(true);
  const target = path + ".holds";
  const plan = await inspectExecutionMigration("d".repeat(64), [{ key: "pending", status: "uncertain", operation: other }]);
  const { digest } = migrationReport(plan);
  applyExecutionMigration(plan, target, digest);
  await expect(reserve(db, refund, [other], "wallet", { migration: { path: target, digest } })).rejects.toMatchObject(lost);
  expect(
    track(new DatabaseSync(path, { readOnly: true }))
      .prepare("SELECT * FROM execution_leases")
      .all(),
  ).toEqual([]);
});
it("does not claim a saved group while a wallet holds its secondary and rechecks it after keeper restart", async () => {
  const { store, open, register, resolve } = await keeperFixture();
  const { work, methods, approve } = await paymentJob();
  const job = { ...work, related: [third, other] };
  await register(job);
  const k = createReservationKeeper({ store, resolve, workerId: "first" });
  expect(await k.enqueue(job)).toBe("added");
  expect(await k.enqueue({ ...job, related: [other, third] })).toBe("duplicate");
  await expect(k.enqueue({ ...job, related: [third] })).rejects.toThrow();
  await k.shutdown();
  const wallet = (await acquireExecutionOwnership(store.leases, other, "wallet"))!;
  const resumed = createReservationKeeper({ store: await open(), resolve, workerId: "keeper" });
  expect(await resumed.poll(budget)).toEqual([]);
  expect(resolve).not.toHaveBeenCalled();
  wallet.release();
  expect(await resumed.poll(budget)).toMatchObject([{ outcome: "completed" }]);
  expect(approve).toHaveBeenCalledOnce();
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
  expect(store.list()).toHaveLength(0);
  const awaitedId = await deriveBusinessOperationId(other);
  expect(() => store.leases.acquire(awaitedId, "other")).toThrow();
  await resumed.shutdown();
});
it("pauses a rehydrated keeper job that drops a member before approval", async () => {
  const { store, register, resolve } = await keeperFixture();
  const { work, methods, approve } = await paymentJob();
  await register(work);
  const keeper = createReservationKeeper({ store, resolve, workerId: "keeper" });
  await keeper.enqueue({ ...work, related: [other] });
  expect(await keeper.poll(budget)).toMatchObject([{ outcome: "paused" }]);
  expect(approve).not.toHaveBeenCalled();
  expect(methods.sendTransaction).not.toHaveBeenCalled();
  await keeper.shutdown();
});
