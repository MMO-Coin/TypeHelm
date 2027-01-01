import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createFilesystemCoverageStore } from "../src/adapters/filesystem.js";
import { createMemoryCoverageStore, createRecoverySession, resumeRecovery, type CoverageStore } from "../src/recoveryApi.js";
import { accepted, error, row } from "./coverage-fixture.js";
import { cursorFixture, cursorOptions, signaturePolicy } from "./cursor-fixture.js";

const settings = (store: CoverageStore = createMemoryCoverageStore()) => ({ ...cursorOptions, policy: signaturePolicy, store });

it("discards staged findings when cancellation arrives while binding the second operation", async () => {
  const { expected, records } = cursorFixture(2);
  const session = await createRecoverySession(expected, settings());
  const controller = new AbortController();
  const real = globalThis.crypto.subtle;
  let operations = 0;
  vi.stubGlobal("crypto", {
    subtle: {
      verify: real.verify.bind(real),
      importKey: real.importKey.bind(real),
      async digest(name: string, bytes: Uint8Array<ArrayBuffer>) {
        const digest = await real.digest(name, bytes);
        if (Buffer.from(bytes).toString().startsWith('["THCV/recover/verify/1"') && ++operations === 2) controller.abort();
        return digest;
      },
    },
  });
  try {
    await expect(session.processBatch(records, { abortSignal: controller.signal })).rejects.toThrowError(error("ABORTED"));
    expect(session.getRecoverySummary()).toMatchObject({ readyRecords: 0n, retrievedRecords: 0n, dirty: false });
  } finally {
    vi.unstubAllGlobals();
  }
  await session.processBatch(records);
  expect(session.getRecoverySummary().complete).toBe(true);
});

it("recovers a published checkpoint after the caller lost the acknowledgement", async () => {
  const { expected, records } = cursorFixture(2);
  const store = createMemoryCoverageStore();
  let digest = "";
  const session = await createRecoverySession(
    expected,
    settings({
      ...store,
      async commit(change) {
        await store.commit(change);
        digest = JSON.parse(Buffer.from(change.bytes).toString()).digest;
        throw new Error("ack lost");
      },
    }),
  );
  await session.processBatch(records);
  await expect(session.commitProgress()).rejects.toThrow("ack lost");
  await expect(session.commitProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  const restored = await resumeRecovery(expected, settings(store), (h) => h.digest === digest);
  expect(restored.getRecoverySummary()).toMatchObject({ complete: true, dirty: false });
  expect((await restored.processBatch(records)).results.every((r) => r.duplicate)).toBe(true);
});

it("restores only the last authenticated publication after closing with unsaved work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "typehelm-session-"));
  try {
    const { expected, records } = cursorFixture();
    const session = await createRecoverySession(expected, settings(createFilesystemCoverageStore(dir)));
    await session.processBatch([records[3]!, records[0]!]);
    const head = await session.commitProgress();
    await session.processBatch([records[2]!]);
    session.close();
    const restored = await resumeRecovery(accepted(records), settings(createFilesystemCoverageStore(dir)), (saved) => saved.digest === head.digest);
    expect(restored.getRecoverySummary()).toMatchObject({ checkpoint: head, readyRecords: 2n, nextPosition: 1n, dirty: false });
    const done = await restored.processBatch(({ position }) => records[Number(position)]!);
    expect(done.results.map((r) => r.position.position)).toEqual([1n, 2n, 4n]);
    const last = await restored.commitProgress();
    expect(last.previousDigest).toBe(head.digest);
    expect(last.cursor.complete).toBe(true);
    restored.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("requires a checkpoint on resume and refuses an implicit reset or failed authentication", async () => {
  const options = settings();
  const { expected } = cursorFixture();
  await expect(resumeRecovery(expected, options, () => true)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  const session = await createRecoverySession(expected, options);
  await session.commitProgress();
  await expect(createRecoverySession(expected, options)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(resumeRecovery(expected, options, () => false)).rejects.toThrowError(error("MISSING_EVIDENCE"));
});

it("rejects changes to a manifest under the same reference, policy, layout, batch size or evidence before authentication", async () => {
  const options = settings();
  const { expected, records } = cursorFixture();
  const session = await createRecoverySession(expected, options);
  await session.processBatch(records);
  await session.commitProgress();
  const approve = vi.fn(() => true);
  await expect(resumeRecovery(accepted([...records.slice(0, -1), row(9)]), options, approve)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  for (const change of [{ batchSize: 1 }, { partitionCount: 2 }, { evidenceRef: "different" }, { policy: { ...signaturePolicy, requireInclusion: true } }])
    await expect(resumeRecovery(expected, { ...options, ...change }, approve)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(approve.mock.calls.length).toBe(0);
});

it("keeps the prior generation after cancellation or a source failure midway through retrieval", async () => {
  const options = settings();
  const { expected, records } = cursorFixture();
  const session = await createRecoverySession(expected, options);
  await session.processBatch([records[0]!]);
  const head = await session.commitProgress();
  const controller = new AbortController();
  await expect(
    session.processBatch(
      ({ position }, { abortSignal }) => {
        expect(abortSignal).toBe(controller.signal);
        if (position === 3n) controller.abort();
        return records[Number(position)]!;
      },
      { abortSignal: controller.signal },
    ),
  ).rejects.toThrowError(error("ABORTED"));
  await expect(
    session.processBatch(({ position }) => {
      if (position === 3n) throw new Error("offline");
      return records[Number(position)]!;
    }),
  ).rejects.toThrow("offline");
  expect(session.getRecoverySummary()).toMatchObject({ readyRecords: 1n, dirty: false });
  const restored = await resumeRecovery(expected, options, (h) => h.digest === head.digest);
  expect(restored.getRecoverySummary()).toEqual(session.getRecoverySummary());
});

it("handles a reader that aborts and throws synchronously without leaking a rejection", async () => {
  const { expected } = cursorFixture();
  const session = await createRecoverySession(expected, settings());
  const controller = new AbortController();
  await expect(
    session.processBatch(
      () => {
        controller.abort();
        throw new Error("transport cancelled");
      },
      { abortSignal: controller.signal },
    ),
  ).rejects.toThrowError(error("ABORTED"));
  expect(session.getRecoverySummary().dirty).toBe(false);
});

it("interrupts a stalled read and ignores the late record after the next batch", async () => {
  const { expected, records } = cursorFixture();
  const session = await createRecoverySession(expected, settings());
  const controller = new AbortController();
  let release!: (r: (typeof records)[number]) => void;
  const waiting = session.processBatch(
    () =>
      new Promise<(typeof records)[number]>((resolve) => {
        release = resolve;
      }),
    { abortSignal: controller.signal },
  );
  controller.abort();
  await expect(waiting).rejects.toThrowError(error("ABORTED"));
  await session.processBatch([records[1]!]);
  release(records[0]!);
  await Promise.resolve();
  expect(session.getRecoverySummary()).toMatchObject({ readyRecords: 1n, nextPosition: 0n });
});

it("keeps verified work retryable when storage fails before publication", async () => {
  const store = createMemoryCoverageStore();
  let fail = true;
  const options = settings({
    ...store,
    commit(change) {
      if (fail) throw new Error("disk full");
      return store.commit(change);
    },
  });
  const { expected, records } = cursorFixture();
  const session = await createRecoverySession(expected, options);
  await session.processBatch(records);
  await expect(session.commitProgress()).rejects.toThrow("disk full");
  expect(session.getRecoverySummary()).toMatchObject({ checkpoint: null, dirty: true, complete: true });
  fail = false;
  expect((await session.commitProgress()).generation).toBe(1n);
});
