import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createReconstructionCoordinator as create, resumeReconstruction as resume } from "../src/reconstructionApi.js";
import { createMemoryCoverageStore, createRecoverySession, type CoverageStore } from "../src/recoveryApi.js";
import { createFilesystemCoverageStore } from "../src/adapters/filesystem.js";
import { accepted, error, row } from "./coverage-fixture.js";
import { cursorFixture, signaturePolicy } from "./cursor-fixture.js";

const settings = (store: CoverageStore = createMemoryCoverageStore()) => ({ partitionCount: 3, evidenceRef: "fixture", policy: signaturePolicy, store });
it.each(["012", "021", "102", "120", "201", "210"])("publishes the same ordered vector across restarts in order %s", async (order) => {
  const { expected, records } = cursorFixture(5);
  const read = ({ position }: { position: bigint }) => records[Number(position)]!;
  const ref = await create(expected, settings());
  for (let id = 0; id < 3; id++) await ref.processPartition(id, read);
  const opts = settings();
  let c = await create(expected, opts);
  for (const id of order) {
    await c.processPartition(Number(id), read);
    const p = await c.commitReconstructionProgress();
    c.close();
    c = await resume(accepted(records), opts, p.digest);
    expect(c.getGlobalCoverage()).toEqual(p.coverage);
  }
  expect(await c.commitReconstructionProgress()).toEqual(await ref.commitReconstructionProgress());
});

it.each(["layout", "batch", "policy", "evidence", "manifest", "extension"])("binds an unwritten vector to its %s", async (field) => {
  const { expected, records } = cursorFixture(3);
  const opts = settings();
  const snapshot = await (await create(expected, opts)).commitReconstructionProgress();
  const changed = {
    ...opts,
    ...(field === "layout"
      ? { partitionCount: 2 }
      : field === "batch"
        ? { batchSize: 1 }
        : field === "evidence"
          ? { evidenceRef: "different" }
          : field === "extension"
            ? { extensions: { schemaVersion: 1 as const, archiveFrameRef: "new" } }
            : {}),
  };
  const { policy, ...strict } = changed;
  const window = field === "manifest" ? accepted([records[0]!, records[1]!, row(7)]) : expected;
  await expect(resume(window, field === "policy" ? strict : changed, snapshot.digest)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
it.each(["missing", "swapped", "damaged", "older"])("cannot silently resume a %s partition", async (kind) => {
  const { expected, records } = cursorFixture(5);
  const opts = settings(),
    c = await create(expected, opts);
  await c.processPartition(0, [records[0]!]);
  const old = await opts.store.load(0, 1 << 20);
  await c.processPartition(0, [records[1]!]);
  await c.processPartition(1, [records[2]!]);
  const p = await c.commitReconstructionProgress();
  const store: CoverageStore = {
    ...opts.store,
    load: async (id, cap) => {
      if (id !== 0) return opts.store.load(id, cap);
      if (kind === "older") return old;
      if (kind === "missing") return [null, null];
      if (kind === "swapped") return opts.store.load(1, cap);
      return [Uint8Array.of(1), Uint8Array.of(2)];
    },
  };
  await expect(resume(expected, { ...opts, store }, p.digest)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
it("checks all references before opening legacy P1 state, including absent partitions", async () => {
  const { expected, records } = cursorFixture(3),
    opts = settings();
  const s = await createRecoverySession(expected, { ...opts, partitionId: 2 });
  await s.processBatch([records[2]!]);
  const pin = await s.commitProgress();
  s.close();
  const approve = vi.fn(() => false);
  await expect(resume(expected, opts, approve)).rejects.toThrowError(error("MISSING_EVIDENCE"));
  expect(approve).toHaveBeenCalledTimes(1);
  const c = await resume(expected, opts, (snap) => snap.heads.length === 1 && snap.heads[0]?.partitionId === 2 && snap.heads[0]?.digest === pin.digest);
  expect(c.listIncompletePartitions()).toEqual([0, 1]);
  expect(c.getGlobalCoverage()).toMatchObject({ readyRecords: 1n, missingRecords: 2n, complete: false });
});
it("never adopts an existing head through the fresh path", async () => {
  const { expected, records } = cursorFixture(3),
    opts = settings();
  await (await create(expected, opts)).processPartition(0, [records[0]!]);
  const c = await create(expected, opts);
  await expect(c.processPartition(0, [])).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(c.commitReconstructionProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
it("requires explicit authentication even when the store is empty", async () => {
  const { expected } = cursorFixture(2);
  await expect(resume(expected, settings(), "")).rejects.toThrowError(error("MISSING_EVIDENCE"));
  await expect(resume(expected, settings(), () => 1 as unknown as boolean)).rejects.toThrowError(error("MISSING_EVIDENCE"));
});
it("survives a failed filesystem publication and ignores a partial temp file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "typehelm-partitions-"));
  try {
    const { expected, records } = cursorFixture(3);
    const opts = settings(createFilesystemCoverageStore(dir)),
      c = await create(expected, opts);
    await c.processPartition(1, [records[1]!]);
    const p = await c.commitReconstructionProgress();
    mkdirSync(join(dir, "coverage-2-0.json.tmp"));
    await expect(c.processPartition(2, [records[2]!])).rejects.toThrowError(error("INVALID_CHECKPOINT_STORE"));
    expect(c.getGlobalCoverage()).toMatchObject({ readyRecords: 1n, activePartitions: 0, complete: false });
    c.close();
    writeFileSync(join(dir, "coverage-0-0.json.tmp"), "partial");
    const fresh = await resume(expected, settings(createFilesystemCoverageStore(dir)), p.digest);
    expect(fresh.listIncompletePartitions()).toEqual([0, 2]);
    await fresh.processPartition(0, [records[0]!]);
    expect(fresh.getGlobalCoverage().readyRecords).toBe(2n);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it("recovers a lost acknowledgement using separately retained partition digests", async () => {
  const { expected, records } = cursorFixture(3);
  const store = createMemoryCoverageStore();
  let durable = "";
  const c = await create(
    expected,
    settings({
      ...store,
      async commit(change) {
        await store.commit(change);
        durable = JSON.parse(Buffer.from(change.bytes).toString()).digest;
        throw Error("lost acknowledgement");
      },
    }),
  );
  await expect(c.processPartition(1, [records[1]!])).rejects.toThrow("lost acknowledgement");
  expect(c.getGlobalCoverage().readyRecords).toBe(0n);
  await expect(c.commitReconstructionProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  const next = await resume(expected, settings(store), (s) => s.heads.length === 1 && s.heads[0]?.digest === durable);
  expect((await next.processPartition(1, [records[1]!])).results[0]?.duplicate).toBe(true);
  expect(next.getGlobalCoverage().retrievedRecords).toBe(1n);
});
