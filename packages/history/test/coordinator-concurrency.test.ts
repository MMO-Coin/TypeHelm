import { expect, it, vi } from "vitest";
import { HistoryError, resolveExpectedCoverage, resolveVerificationLimits, validateManifest, type VerificationLimits } from "../src/index.js";
import { createReconstructionCoordinator as create, resumeReconstruction as resume } from "../src/reconstructionApi.js";
import { createMemoryCoverageStore, type CoverageStore } from "../src/recoveryApi.js";
import { manifest, error } from "./coverage-fixture.js";
import { cursorFixture, signaturePolicy } from "./cursor-fixture.js";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}
function setup(limits: Partial<VerificationLimits> = {}, n = 3) {
  const { records } = cursorFixture(n);
  const expected = resolveExpectedCoverage(validateManifest(manifest(records), resolveVerificationLimits(limits)), () => true);
  const opts = { store: createMemoryCoverageStore(), evidenceRef: "bounded", partitionCount: n, policy: signaturePolicy };
  return { expected, opts, records };
}
it.each([1, 2, 4, 8])("reserves at most %i active partitions before calling any host code", async (count) => {
  const { expected, opts, records } = setup({ maxActivePartitions: count, maxConcurrency: 10, maxBatchBytes: 1 << 20, maxCheckpointBytes: 1 << 18 }, count + 1);
  const c = await create(expected, opts);
  const lock = gate();
  const busy = Array.from({ length: count }, (_, i) =>
    c.processPartition(i, async () => {
      await lock.wait;
      return records[i]!;
    }),
  );
  expect(c.getGlobalCoverage()).toMatchObject({ activePartitions: count, readyRecords: 0n, complete: false });
  const extra = vi.fn(() => null);
  await expect(c.processPartition(count, extra)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { field: "maxActivePartitions" } });
  expect(extra).not.toHaveBeenCalled();
  lock.release();
  await Promise.all(busy);
  await c.processPartition(count, [records[count]!]);
  expect(c.getGlobalCoverage()).toMatchObject({ activePartitions: 0, readyRecords: BigInt(count + 1), complete: true });
});
it.each(["maxConcurrency", "maxInFlightBytes"])("respects shared %s independently of the partition cap", async (field) => {
  const { expected, opts } = setup(field === "maxConcurrency" ? { maxConcurrency: 1 } : { maxInFlightBytes: 4 << 20 });
  const c = await create(expected, opts);
  const lock = gate();
  const busy = c.processPartition(0, async () => {
    await lock.wait;
    return null;
  });
  await expect(c.processPartition(1, [])).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { field } });
  lock.release();
  await busy;
});
it("rejects a second writer, a progress snapshot and close while the same partition is busy", async () => {
  const { expected, opts } = setup();
  const c = await create(expected, opts);
  const lock = gate();
  const busy = c.processPartition(0, async () => {
    await lock.wait;
    return null;
  });
  await expect(c.processPartition(0, [])).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(c.commitReconstructionProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(c.close).toThrowError(error("STALE_CHECKPOINT"));
  lock.release();
  await busy;
  c.close();
});
it("keeps a global snapshot exclusive until the last read completes", async () => {
  const { expected, opts } = setup();
  const lock = gate();
  const c = await create(expected, {
    ...opts,
    store: {
      ...opts.store,
      async load(id, cap) {
        await lock.wait;
        return opts.store.load(id, cap);
      },
    },
  });
  const busy = c.commitReconstructionProgress();
  await expect(c.processPartition(0, [])).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(c.commitReconstructionProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(c.close).toThrowError(error("STALE_CHECKPOINT"));
  lock.release();
  await busy;
  c.close();
});
it.each(["same", "different"])("checks concurrent P1 writers publishing %s bytes", async (kind) => {
  const { expected, opts, records } = setup();
  const gateA = gate(),
    gateB = gate();
  let waiting = 0;
  const store: CoverageStore = {
    ...opts.store,
    async commit(change) {
      if (++waiting === 2) gateA.release();
      await gateA.wait;
      if (waiting === 2) {
        waiting++;
        const response = await opts.store.commit(change);
        gateB.release();
        return response;
      }
      await gateB.wait;
      return opts.store.commit(change);
    },
  };
  const a = await create(expected, { ...opts, store }),
    b = await create(expected, { ...opts, store });
  const record = records[0]!;
  const results = await Promise.allSettled([
    a.processPartition(0, [record]),
    b.processPartition(0, [kind === "same" ? record : { ...record, executionMetadataBytes: Uint8Array.of(2) }]),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(kind === "same" ? 2 : 1);
  if (kind === "same") expect(await a.commitReconstructionProgress()).toEqual(await b.commitReconstructionProgress());
  else expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "STALE_CHECKPOINT" } });
  const winner = results[0]?.status === "fulfilled" ? a : b;
  const p = await winner.commitReconstructionProgress();
  expect(p.coverage.retrievedRecords).toBe(1n);
  expect(p.heads[0]?.generation).toBe(1n);
});
it.each(["changed", "new"])("detects a %s head between authentication and restoration", async (kind) => {
  const { expected, opts, records } = setup();
  const c = await create(expected, opts);
  const writerStore = createMemoryCoverageStore();
  const writer = await create(expected, { ...opts, store: writerStore });
  await c.processPartition(0, [records[0]!]);
  await writer.processPartition(0, [records[0]!]);
  const id = kind === "changed" ? 0 : 1;
  await writer.processPartition(id, [{ ...records[id]!, executionMetadataBytes: Uint8Array.of(2) }]);
  const p = await c.commitReconstructionProgress();
  let reads = 0;
  const store: CoverageStore = {
    ...opts.store,
    load: (partition, cap) => {
      if (partition !== id || ++reads === 1) return opts.store.load(partition, cap);
      return writerStore.load(partition, cap);
    },
  };
  await expect(resume(expected, { ...opts, store }, p.digest)).rejects.toThrowError(error(kind === "changed" ? "MISSING_EVIDENCE" : "STALE_CHECKPOINT"));
});
it("invalidates an earlier complete summary when another worker reports a late conflict", async () => {
  const { expected, opts, records } = setup({}, 1);
  const a = await create(expected, opts);
  await a.processPartition(0, records);
  const p = await a.commitReconstructionProgress();
  const b = await resume(expected, opts, p.digest);
  await b.processPartition(0, [{ ...records[0]!, executionMetadataBytes: Uint8Array.of(8) }]);
  await expect(a.commitReconstructionProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(a.getGlobalCoverage().complete).toBe(false);
  expect(a.listIncompletePartitions()).toEqual([0]);
  await expect(resume(expected, opts, p.digest)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
it.each(["before", "reader", "write"])("handles cancellation at %s and always releases the worker", async (when) => {
  const { expected, opts, records } = setup();
  const controller = new AbortController();
  const c = await create(expected, {
    ...opts,
    store: {
      ...opts.store,
      commit(change) {
        if (when === "write") controller.abort();
        return opts.store.commit(change);
      },
    },
  });
  if (when === "before") controller.abort();
  const work = c.processPartition(
    0,
    () => {
      if (when === "reader") controller.abort();
      return records[0]!;
    },
    { abortSignal: controller.signal },
  );
  if (when === "write") await work;
  else await expect(work).rejects.toThrowError(error("ABORTED"));
  expect(c.getGlobalCoverage()).toMatchObject({ activePartitions: 0, readyRecords: when === "write" ? 1n : 0n });
  await c.processPartition(0, [records[0]!]);
  expect(c.getGlobalCoverage().readyRecords).toBe(1n);
});
it("reserves both previous slots and a proposed checkpoint before starting a worker", async () => {
  const { expected, opts } = setup({ maxBatchBytes: 1 << 20, maxInFlightBytes: 2 << 20 });
  const read = vi.spyOn(opts.store, "load");
  await expect(create(expected, opts)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED", details: { field: "maxInFlightBytes", actual: 3n << 20n } });
  expect(read).not.toHaveBeenCalled();
});
it.each(["ABORTED", "LIMIT_EXCEEDED", "INVALID_CHECKPOINT_STORE"] as const)(
  "withholds completion after a lost dispute acknowledgement labelled %s",
  async (code) => {
    const { expected, opts, records } = setup({}, 1);
    let fail = false;
    const store: CoverageStore = {
      ...opts.store,
      async commit(change) {
        const result = await opts.store.commit(change);
        if (fail) throw new HistoryError(code, "acknowledgement lost");
        return result;
      },
    };
    const c = await create(expected, { ...opts, store });
    await c.processPartition(0, records);
    const p = await c.commitReconstructionProgress();
    expect(p.coverage.complete).toBe(true);
    fail = true;
    await expect(c.processPartition(0, [{ ...records[0]!, executionMetadataBytes: Uint8Array.of(1) }])).rejects.toThrowError(error(code));
    expect(c.getGlobalCoverage().complete).toBe(false);
    expect(c.listIncompletePartitions()).toEqual([0]);
    await expect(c.commitReconstructionProgress()).rejects.toThrowError(error("STALE_CHECKPOINT"));
    await expect(resume(expected, opts, p.digest)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  },
);
it("drops a previously complete partition when its checkpoint becomes unreadable", async () => {
  const { expected, opts, records } = setup({}, 1);
  let fail = false;
  const store: CoverageStore = {
    ...opts.store,
    load(id, cap) {
      if (fail) throw Error("read failed");
      return opts.store.load(id, cap);
    },
  };
  const c = await create(expected, { ...opts, store });
  await c.processPartition(0, records);
  expect(c.getGlobalCoverage().complete).toBe(true);
  fail = true;
  await expect(c.commitReconstructionProgress()).rejects.toThrow("read failed");
  expect(c.getGlobalCoverage().complete).toBe(false);
  expect(c.listIncompletePartitions()).toEqual([0]);
});
it("releases the global lock after an aborted progress check", async () => {
  const { expected, opts } = setup();
  const c = await create(expected, opts);
  await expect(c.commitReconstructionProgress({ abortSignal: { aborted: true } })).rejects.toThrowError(error("ABORTED"));
  const p = await c.commitReconstructionProgress();
  await expect(resume(expected, opts, p.digest, { abortSignal: { aborted: true } })).rejects.toThrowError(error("ABORTED"));
  expect((await c.commitReconstructionProgress()).digest).toBe(p.digest);
});
