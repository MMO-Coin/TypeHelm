import { expect, it, vi } from "vitest";
import { createTransactionCoordinator } from "../../src/execution/transaction-coordinator.js";
import { acquireExecutionReservation as reserve, executeReservedTransaction } from "../../src/execution/node.js";
import { openSqliteKeeperStore } from "@typehelm/cli/execution/node";
import { createMmoAdapter } from "../../scripts/mmo-adapter.ts";
import { refund } from "../fixtures/production/operations.js";
import { leaseFile, lost } from "../execution-lease.js";
import { transactionExample } from "../transaction-execution.js";
import { key } from "../proof-f2.js";

const other = { ...refund, scope: key(8), nonce: 4n };
const policy = { durationMs: 100, heartbeatMs: 45 };
// Advance the lease clock with the worker suspended. A real interval firing
// inside the simulated RPC would abort the call before the peer has acquired.
function suspendHeartbeat(now: number) {
  vi.useFakeTimers({ now, toFake: ["Date", "setInterval", "clearInterval"] });
}

it.each([
  [0, false],
  [1, false],
  [0, true],
  [1, true],
] as const)("reconciles a lost v%i acknowledgement without repeat approval or send (ack lost before takeover=%s)", async (version, lostBeforeTakeover) => {
  const { open } = leaseFile();
  const a = await open(true),
    b = await open();
  const { options, methods, approve, control, verifyEffects } = await transactionExample(version);
  suspendHeartbeat(100);
  const owner = (await reserve(a, refund, [other], "wallet", policy))!;
  const send = methods.sendTransaction.getMockImplementation()!;
  // A transport deadline may settle the old owner's call before the keeper's
  // asynchronous journal lookup finishes. Observe both completions independently.
  let takeover: ReturnType<typeof reserve> | undefined;
  const acquire = () => reserve(b, refund, [other], "keeper", policy);
  methods.sendTransaction.mockImplementation((wire) => ({
    send: async () => {
      const signature = await send(wire).send();
      vi.setSystemTime(200);
      if (lostBeforeTakeover) throw new Error("Acknowledgement lost after acceptance");
      takeover = acquire();
      await takeover;
      return signature;
    },
  }));
  await expect(executeReservedTransaction(owner, options, approve)).rejects.toMatchObject(lost);
  expect(owner.signal.aborted).toBe(true);
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
  const worker = await (lostBeforeTakeover ? acquire() : takeover);
  if (!worker) throw Error("Expected the keeper to take over the expired group");
  expect(worker.action).toBe("reconcile");
  control.hide = true;
  expect(await executeReservedTransaction(worker, options)).toBe("pending");
  worker.release();
  control.hide = false;
  const recovery = (await reserve(a, refund, [other], "recovery"))!;
  expect(await executeReservedTransaction(recovery, options)).toBe("completed");
  expect(verifyEffects).toHaveBeenCalledOnce();
  recovery.release();
  const again = (await reserve(b, refund, [other], "keeper"))!;
  expect(again.action).toBe("verify-receipt");
  expect(await executeReservedTransaction(again, options, approve)).toBe("completed");
  again.release();
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
  expect(approve).toHaveBeenCalledOnce();
});
it("fences the original owner after wallet review and requires a new approval on takeover", async () => {
  const { open } = leaseFile();
  const a = await open(true),
    b = await open();
  const { options, approve, methods } = await transactionExample();
  suspendHeartbeat(10);
  const old = (await reserve(a, refund, [other], "first", policy))!;
  const coordinator = await createTransactionCoordinator({ ...options, store: old.store });
  const review = await coordinator.prepareExecution();
  vi.setSystemTime(110);
  const next = (await reserve(b, refund, [other], "second"))!;
  expect(next.action).toBe("fresh-approval");
  await expect(coordinator.submitExecution(review, await approve())).rejects.toMatchObject(lost);
  await expect(executeReservedTransaction(next, options)).rejects.toMatchObject(lost);
  expect(methods.sendTransaction).not.toHaveBeenCalled();
  expect(await executeReservedTransaction(next, options, approve)).toBe("completed");
  expect(approve).toHaveBeenCalledTimes(2);
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
  next.release();
});
it("blocks a stale group after the submitting write and before transport handoff", async () => {
  const { open } = leaseFile();
  const db = await open(true);
  const { options, approve, methods } = await transactionExample();
  suspendHeartbeat(10);
  const old = (await reserve(db, refund, [other], "wallet", policy))!;
  const write = old.store.compareAndSwap;
  vi.spyOn(old.store, "compareAndSwap").mockImplementation(async (id, before, next) => {
    const changed = await write(id, before, next);
    const raw = JSON.parse(next.slice(65))[4];
    if (changed && JSON.parse(raw.slice(65)).events.at(-1)?.status === "submitting") vi.setSystemTime(110);
    return changed;
  });
  await expect(executeReservedTransaction(old, options, approve)).rejects.toMatchObject(lost);
  const current = (await reserve(db, refund, [other], "recovery"))!;
  expect(current.action).toBe("reconcile");
  expect(await executeReservedTransaction(current, options)).toBe("pending");
  expect(methods.sendTransaction).not.toHaveBeenCalled();
  current.release();
});
it("coordinates eight wallet, keeper and recovery clients with one accepted payment", async () => {
  const { path, track } = leaseFile();
  const clients = [];
  for (let i = 0; i < 8; i++) {
    const db = track(await openSqliteKeeperStore(path, { create: i === 0 }));
    clients.push(createMmoAdapter(db, "client-" + i));
  }
  const { options, methods, approve, control } = await transactionExample(1);
  const job = { ...options, approve, related: [other], submission: { ...options.submission, maxAttempts: 1 } };
  control.hide = true;
  const results = await Promise.allSettled(clients.map((client) => client.perform(job)));
  expect(results.filter((r) => r.status === "fulfilled")).toEqual([{ status: "fulfilled", value: "pending" }]);
  for (const result of results) if (result.status === "rejected") expect(result.reason.message).toMatch(/reserved|Reconcile/);
  expect(await clients[1].recover(job)).toBe("pending");
  control.hide = false;
  expect(await clients[2].schedule(job, async () => true)).toBe("completed");
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
  expect(approve).toHaveBeenCalledOnce();
});
