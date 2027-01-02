import { expect, it, vi } from "vitest";
import { createLandingCoordinator as create, resumeLandingExecution as resume, type HistoryRpc } from "../../src/execution.js";
import { reply, status, hang } from "../execution-retry.js";
import { transactionExample } from "../transaction-execution.js";
import { key } from "../proof-f2.js";

async function setup() {
  const f = await transactionExample();
  const { methods: m } = f;
  const read = m.getSignatureStatuses.getMockImplementation()!;
  const history = m.getTransaction.getMockImplementation()!;
  const backup = { getGenesisHash: m.getGenesisHash, getSignatureStatuses: vi.fn(read), getTransaction: vi.fn(history), sendTransaction: vi.fn() };
  const observer = backup as unknown as HistoryRpc;
  const policy = { observers: [observer], pollIntervalMs: 1, observationRetries: 2 };
  return { ...f, m, read, history, backup, observer, policy };
}
it("uses verified read-only failover after a dropped acknowledgement", async () => {
  const f = await setup();
  const send = f.m.sendTransaction.getMockImplementation()!;
  f.m.sendTransaction.mockImplementation((wire) => ({
    send: async () => {
      await send(wire).send();
      f.m.getSignatureStatuses.mockImplementation(hang);
      f.m.getTransaction.mockImplementation(hang);
      throw new TypeError("lost response");
    },
  }));
  const options = { ...f.options, submission: { ...f.options.submission, timeoutMs: 250 } };
  const run = await create(options, f.policy);
  expect(await run.execute(f.approve)).toBe("completed");
  expect((await resume(options, run.executionId, f.policy)).status).toBe("completed");
  expect(f.backup.sendTransaction).not.toHaveBeenCalled();
  expect(f.m.sendTransaction).toHaveBeenCalledOnce();
  expect(f.verifyEffects).toHaveBeenCalledTimes(2);
});
it("retries a read outage before the first send", async () => {
  const f = await setup();
  f.m.getSignatureStatuses.mockImplementationOnce(() => {
    throw new TypeError("offline");
  });
  const run = await create(f.options, f.policy);
  expect(await run.execute(f.approve)).toBe("completed");
  expect(f.m.getSignatureStatuses.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(f.m.sendTransaction).toHaveBeenCalledOnce();
});
it("does not send on an empty fallback while the primary is down", async () => {
  const f = await setup();
  f.m.getSignatureStatuses.mockImplementation(() => {
    throw new TypeError("offline");
  });
  const run = await create(f.options, f.policy);
  expect(await run.execute(f.approve)).toBe("pending");
  expect(f.m.sendTransaction).not.toHaveBeenCalled();
  expect(f.backup.sendTransaction).not.toHaveBeenCalled();
});
it("keeps a required witness mandatory during failover", async () => {
  const f = await setup();
  const required = {
    ...f.backup,
    getSignatureStatuses: () => {
      if (f.m.sendTransaction.mock.calls.length) throw new Error("down");
      return f.read();
    },
  } as unknown as HistoryRpc;
  const options = { ...f.options, submission: { ...f.options.submission, witnesses: [required] } };
  expect(await (await create(options, f.policy)).execute(f.approve)).toBe("pending");
  expect(f.m.sendTransaction).toHaveBeenCalledOnce();
  expect(f.verifyEffects).not.toHaveBeenCalled();
});
it.each(["cluster", "slot", "outcome", "fee", "ack"] as const)("rejects conflicting %s evidence", async (issue) => {
  const f = await setup();
  if (issue === "cluster") f.backup.getGenesisHash = () => reply(key(72));
  if (issue === "slot" || issue === "outcome")
    f.backup.getSignatureStatuses.mockImplementation(() =>
      f.m.sendTransaction.mock.calls.length ? status("confirmed", issue === "outcome" ? "AccountInUse" : null, issue === "slot" ? 110n : 109n) : f.read(),
    );
  if (issue === "fee")
    f.backup.getTransaction.mockImplementation(() => ({
      send: async () => {
        const tx = (await f.history().send()) as { meta: Record<string, unknown> } | null;
        return tx ? { ...tx, meta: { ...tx.meta, fee: 6000n } } : null;
      },
    }));
  if (issue === "ack") f.m.sendTransaction.mockImplementation(() => reply("unrelated") as never);
  const run = await create(f.options, f.policy);
  expect(await run.execute(f.approve)).toBe("disputed");
  expect(f.m.sendTransaction).toHaveBeenCalledTimes(issue === "cluster" ? 0 : 1);
  expect(f.backup.sendTransaction).not.toHaveBeenCalled();
  expect(f.verifyEffects).not.toHaveBeenCalled();
});
it("distinguishes missing signed history from a transport outage", async () => {
  const f = await setup();
  f.backup.getTransaction.mockImplementation(() => reply(null));
  const run = await create(f.options, f.policy);
  expect(await run.execute(f.approve)).toBe("pending");
  expect(f.verifyEffects).not.toHaveBeenCalled();
  f.backup.getTransaction.mockImplementation(f.history);
  expect(await run.reconcileExecution()).toBe("completed");
  expect(f.m.sendTransaction).toHaveBeenCalledOnce();
});
it("never lets partial visibility trigger another delivery", async () => {
  const f = await setup();
  f.backup.getTransaction.mockImplementation(() => reply(null));
  f.backup.getSignatureStatuses.mockImplementation(() => status());
  const run = await create(f.options, f.policy);
  expect(await run.execute(f.approve)).toBe("pending");
  f.backup.getTransaction.mockImplementation(f.history);
  f.backup.getSignatureStatuses.mockImplementation(f.read);
  expect(await run.reconcileExecution()).toBe("completed");
  expect(f.m.sendTransaction).toHaveBeenCalledOnce();
});
it("rejects duplicate observers and unsafe policy values", async () => {
  const f = await setup();
  for (const invalid of [
    { observers: [f.observer, f.observer] },
    { observers: [f.options.rpc] },
    { pollIntervalMs: 0 },
    { observationRetries: 21 },
    { minRemainingBlocks: 0n },
  ]) {
    expect(() => create(f.options, invalid)).toThrow(RangeError);
  }
  await expect(create({ ...f.options, submission: { ...f.options.submission, maxAttempts: 4 } })).rejects.toThrow();
});
