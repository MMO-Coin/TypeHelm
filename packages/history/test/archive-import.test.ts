import { expect, it, vi } from "vitest";
import { encodeHistoricalRecord } from "../src/index.js";
import { decodeImportCheckpoint, importArchiveBundle, importHistoricalArchive, type ArchiveBundleSource } from "../src/reconstructionApi.js";
import { records, bundle, path } from "./bundle-fixture.js";
import { error } from "./coverage-fixture.js";
import { fixture, memory } from "./import-fixture.js";

it.each(["none", "prefix-rle"] as const)("imports %s frames once and publishes after EOF", async (codec) => {
  const f = await fixture(codec);
  const result = await f.run();
  expect(result).toMatchObject({ status: "published", archiveIntegrity: "matched", committedBatches: 4, root: f.root });
  expect(f.visible()).toEqual(records.slice(0, 7).map((r) => encodeHistoricalRecord(r)));
  expect(f.batches.map((b) => b.frames.length)).toEqual([2, 2, 2, 1]);
  for (const [i, { bytes, checkpoint: cp }] of f.batches.entries()) {
    expect(await decodeImportCheckpoint(bytes)).toEqual(cp);
    expect(cp.generation).toBe(BigInt(i + 1));
    expect(cp.previousDigest).toBe(f.batches[i - 1]?.checkpoint.digest ?? null);
    expect(cp.nextRecordOrdinal).toBe(BigInt(Math.min(7, 2 * i + 2)));
    expect(cp.previousFramePrefix.length > 0).toBe(codec === "prefix-rle");
  }
  expect(result.checkpoint.nextByteOffset).toBe(BigInt(f.input.length - 44));
  expect(result.checkpoint.globalFrontier.root).toEqual(f.root);
  const retry = await f.run();
  expect(retry).toEqual({ ...result, committedBatches: 0 });
  expect(f.visible()).toHaveLength(7);
});
it.each(["none", "prefix-rle"] as const)("publishes a verified empty %s archive", async (codec) => {
  const f = await fixture(codec, true, 0);
  expect(await f.run({ maxBatches: 1 })).toMatchObject({ status: "paused", checkpoint: { lastIdentity: null, nextRecordOrdinal: 0n } });
  expect(await f.run()).toMatchObject({ status: "published", root: f.root, committedBatches: 0 });
});
it.each([1, 2, 3, 5, 7, 20])("keeps order with a batch cap of %i", async (maxBatchRecords) => {
  const f = await fixture();
  await importHistoricalArchive(f.source, f.root, { ...f.options, limits: { maxBatchRecords } }, f.store);
  expect(f.batches.every((b) => b.frames.length <= maxBatchRecords)).toBe(true);
  expect(f.frames).toEqual(records.slice(0, 7).map((r) => encodeHistoricalRecord(r)));
});
it("bounds pending bytes separately from the record count", async () => {
  const f = await fixture();
  const max = encodeHistoricalRecord(records[0]!).length;
  const limits = { maxRecordBytes: max, maxIdentifierBytes: 64, maxBatchBytes: max * 2 };
  await importHistoricalArchive(f.source, f.root, { ...f.options, limits }, f.store);
  expect(f.batches.map((b) => b.frames.length)).toEqual([2, 2, 2, 1]);
});
it.each([0, -1, 0.5, NaN, Infinity])("rejects invalid maxBatches %s", async (maxBatches) => {
  const f = await fixture();
  await expect(f.run({ maxBatches })).rejects.toThrowError(error("INVALID_LIMIT"));
  expect(f.offsets).toEqual([]);
});
it.each(["bytes", "decoded", "records", "checkpoint", "workspace", "ratio", "codec"])("enforces host %s limits", async (which) => {
  const f = await fixture();
  const opts = {
    ...f.options,
    ...(which === "bytes"
      ? { maxArchiveBytes: 1n }
      : which === "decoded"
        ? { maxDecodedArchiveBytes: 1n }
        : which === "records"
          ? { maxArchiveRecords: 3n }
          : which === "checkpoint"
            ? { limits: { maxCheckpointBytes: 64 } }
            : which === "workspace"
              ? { limits: { maxInFlightBytes: 2 << 20, maxBatchBytes: 1 << 20 } }
              : which === "ratio"
                ? { maxExpansionRatio: 0 }
                : { compression: "none" as const }),
  };
  await expect(importHistoricalArchive(f.source, f.root, opts, f.store)).rejects.toThrow();
  expect(f.batches).toHaveLength(0);
});
it.each(["root", "context", "count", "footer", "truncation", "trailing", "frame", "magic", "codec"])("withholds publication on a bad %s", async (which) => {
  const f = await fixture();
  const root = { ...f.root };
  let input = f.input;
  if (which === "root") root.hash = "0".repeat(64);
  if (which === "context") root.contextHash = "0".repeat(64);
  if (which === "count") root.leafCount++;
  if (which === "footer") input[input.length - 1] = input[input.length - 1]! ^ 1;
  if (which === "truncation") input = input.subarray(0, -10);
  if (which === "trailing") input = Buffer.concat([input, Buffer.of(1)]);
  if (which === "frame") input[input.length - 45] = input[input.length - 45]! ^ 1;
  if (which === "magic") input[0] = 0;
  if (which === "codec") input[5] = 9;
  const publish = vi.fn(f.store.publish);
  await expect(importHistoricalArchive({ seekable: false, openPart: () => input }, root, f.options, { ...f.store, publish })).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
  expect(f.frames.length).toBeLessThan(7);
  expect(f.visible()).toHaveLength(0);
});
it("recomputes the staged root before publication", async () => {
  const f = await fixture("none");
  const store = {
    ...f.store,
    commit(batch: Parameters<typeof f.store.commit>[0]) {
      const result = f.store.commit(batch);
      if (batch.checkpoint.nextRecordOrdinal === 7n) f.frames[0] = encodeHistoricalRecord({ ...records[0]!, transactionBytes: Buffer.of(0) });
      return result;
    },
  };
  await expect(f.run({}, store)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(f.visible()).toHaveLength(0);
});
it.each([true, false])("resumes across raw and compressed part boundaries with seekable=%s", async (seekable) => {
  const b = await bundle(["none", "prefix-rle", "none"], true, [
    [0, 1],
    [2, 3, 4],
    [6, 7],
  ]);
  const f = memory();
  const offsets: bigint[] = [];
  const source: ArchiveBundleSource = seekable
    ? {
        seekable: true,
        readFile: b.source.readFile,
        openPart(n, offset) {
          offsets.push(offset);
          return b.files.get(path(n))!.subarray(Number(offset));
        },
      }
    : b.source;
  const options = { ...b.options, verificationLimits: { maxBatchRecords: 2 } };
  for (const [i, n] of [2n, 4n, 5n, 7n].entries()) {
    const step = await importArchiveBundle(source, options, f.store, { maxBatches: 1 });
    expect(step).toMatchObject({ status: "paused", checkpoint: { nextRecordOrdinal: n, archivePart: [0, 1, 1, 2][i] } });
    expect(f.visible()).toHaveLength(0);
  }
  const result = await importArchiveBundle(source, options, f.store);
  expect(result).toMatchObject({ status: "published", root: b.options.expectedRoot, committedBatches: 0 });
  expect(f.visible()).toHaveLength(7);
  expect(f.batches).toHaveLength(4);
  if (seekable) expect(offsets).toContain(f.batches[1]!.checkpoint.nextByteOffset);
});
it("detects replacement of an earlier part even after progress in the next one", async () => {
  const b = await bundle();
  const f = memory();
  await importArchiveBundle(b.source, b.options, f.store, { maxBatches: 2 });
  b.files.set(path(0), b.files.get(path(1))!);
  await expect(importArchiveBundle(b.source, b.options, f.store)).rejects.toThrow();
  expect(f.visible()).toHaveLength(0);
});
it("refuses an alternate catalog for the same global root", async () => {
  const a = await bundle(),
    b = await bundle(["prefix-rle", "none"]);
  const f = memory();
  await importArchiveBundle(a.source, a.options, f.store, { maxBatches: 1 });
  await expect(importArchiveBundle(b.source, b.options, f.store)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(b.opened).toEqual([]);
});
