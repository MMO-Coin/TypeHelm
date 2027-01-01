import { expect, it } from "vitest";
import { createMemoryCoverageStore, createRecoverySession, resumeRecovery, type CoverageStore } from "../src/recoveryApi.js";
import { error } from "./coverage-fixture.js";
import { cursorFixture, cursorOptions, signaturePolicy } from "./cursor-fixture.js";

const settings = (store: CoverageStore = createMemoryCoverageStore()) => ({ ...cursorOptions, policy: signaturePolicy, store });
function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

it("rejects concurrent work, publication and close during a read and never exposes half a batch", async () => {
  const { expected, records } = cursorFixture();
  const session = await createRecoverySession(expected, settings());
  const pause = gate(),
    entered = gate();
  const job = session.processBatch(async ({ position }) => {
    if (position === 2n) {
      entered.release();
      await pause.wait;
    }
    return records[Number(position)]!;
  });
  await entered.wait;
  expect(session.getRecoverySummary().retrievedRecords).toBe(0n);
  await expect(session.processBatch(records)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(session.commitProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(() => session.close()).toThrowError(error("STALE_CHECKPOINT"));
  pause.release();
  await job;
  expect(session.getRecoverySummary().complete).toBe(true);
});

it("serializes durable writes and honors a successful acknowledgement after cancellation", async () => {
  const { expected, records } = cursorFixture();
  const store = createMemoryCoverageStore(),
    pause = gate(),
    entered = gate();
  const options = settings({
    ...store,
    async commit(change) {
      entered.release();
      await pause.wait;
      return store.commit(change);
    },
  });
  const session = await createRecoverySession(expected, options);
  await session.processBatch(records);
  const controller = new AbortController();
  const publishing = session.commitProgress({ abortSignal: controller.signal });
  await entered.wait;
  controller.abort();
  await expect(session.commitProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(session.processBatch(records)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(session.getRecoverySummary().checkpoint).toBeNull();
  pause.release();
  const head = await publishing;
  expect(session.getRecoverySummary()).toMatchObject({ dirty: false, checkpoint: head });
  const reopened = await resumeRecovery(expected, options, (h) => h.digest === head.digest);
  expect(reopened.getRecoverySummary().complete).toBe(true);
});

it("aborts preparation before the store can publish and allows a retry", async () => {
  const { expected, records } = cursorFixture();
  const controller = new AbortController();
  const store = createMemoryCoverageStore();
  let cancel = false;
  const session = await createRecoverySession(
    expected,
    settings({
      ...store,
      load(id, max) {
        if (cancel) controller.abort();
        return store.load(id, max);
      },
    }),
  );
  await session.processBatch(records);
  cancel = true;
  await expect(session.commitProgress({ abortSignal: controller.signal })).rejects.toThrowError(error("ABORTED"));
  expect(await store.load(0, 1 << 20)).toEqual([null, null]);
  expect(session.getRecoverySummary().dirty).toBe(true);
  expect((await session.commitProgress()).generation).toBe(1n);
});

it("prevents stale sessions from overwriting different progress", async () => {
  const { expected, records } = cursorFixture();
  const options = settings();
  const a = await createRecoverySession(expected, options),
    b = await createRecoverySession(expected, options);
  await a.processBatch([records[0]!]);
  await b.processBatch([records[1]!]);
  const results = await Promise.allSettled([a.commitProgress(), b.commitProgress()]);
  expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
  const failed = results.find((r) => r.status === "rejected")!;
  expect(failed.reason).toMatchObject({ code: "STALE_CHECKPOINT" });
  const winner = results.find((r) => r.status === "fulfilled")!;
  const resumed = await resumeRecovery(expected, options, (h) => h.digest === winner.value.digest);
  expect(resumed.getRecoverySummary().readyRecords).toBe(1n);
});

it("allows separate partitions to publish into one store independently", async () => {
  const { expected, records } = cursorFixture();
  const options = { ...settings(), partitionCount: 2 };
  const a = await createRecoverySession(expected, options),
    b = await createRecoverySession(expected, { ...options, partitionId: 1 });
  await Promise.all([a.processBatch(records.slice(0, 3)), b.processBatch(records.slice(3))]);
  const heads = await Promise.all([a.commitProgress(), b.commitProgress()]);
  expect(heads.map((h) => h.cursor.nextPosition)).toEqual([3n, 5n]);
  expect(heads.every((h) => h.cursor.complete)).toBe(true);
});
