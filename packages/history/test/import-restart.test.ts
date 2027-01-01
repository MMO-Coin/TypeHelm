import { expect, it, vi } from "vitest";
import { importHistoricalArchive, decodeImportCheckpoint, type ReconstructionStore } from "../src/reconstructionApi.js";
import { sealImportCheckpoint } from "../src/importCheckpoint.js";
import { resolveVerificationLimits } from "../src/index.js";
import { error } from "./coverage-fixture.js";
import { parse, encode } from "./page-fixture.js";
import { fixture } from "./import-fixture.js";

it("rejects an empty checkpoint rebound to a nonempty archive before reading", async () => {
  const empty = await fixture("none", true, 0);
  const { checkpoint } = await empty.run({ maxBatches: 1 });
  const f = await fixture("none");
  const { bytes } = await sealImportCheckpoint({ ...checkpoint, rootHash: f.root.hash, partDigest: f.root.hash }, resolveVerificationLimits());
  await expect(f.run({}, { ...f.store, load: () => ({ bytes, published: false }) })).rejects.toMatchObject({ code: "STALE_CHECKPOINT" });
  expect(f.offsets).toEqual([]);
});

for (const seekable of [true, false]) {
  it.each(["none", "prefix-rle"] as const)("restores every %s boundary with seekable=" + seekable, async (codec) => {
    const f = await fixture(codec, seekable),
      reference = await fixture(codec, seekable);
    const expected = await reference.run();
    let expectedDigest: string | null = null;
    for (let n = 0; n < 4; n++) {
      const paused = await f.run({ maxBatches: 1, expectedDigest });
      expect(paused.status).toBe("paused");
      expect(paused).not.toHaveProperty("archiveIntegrity");
      expect(paused.checkpoint).toEqual(reference.batches[n]!.checkpoint);
      expectedDigest = paused.checkpoint.digest;
      expect(f.visible()).toEqual([]);
    }
    const final = await f.run({ expectedDigest });
    expect(final).toEqual({ ...expected, committedBatches: 0 });
    expect(f.visible()).toEqual(reference.visible());
    expect(f.offsets.filter((n) => n !== 0n)).toEqual(seekable ? f.batches.map((b) => b.checkpoint.nextByteOffset) : []);
  });
  it.each(["header", "encoded prefix", "suffix", "footer", "staged frame", "lost frame"])("rejects changed %s with seekable=" + seekable, async (kind) => {
    const f = await fixture("prefix-rle", seekable);
    const first = await f.run({ maxBatches: 1 });
    const offset = Number(first.checkpoint.nextByteOffset);
    if (kind === "staged frame") f.frames[0]!.fill(0);
    else if (kind === "lost frame") f.frames.pop();
    else {
      const index = kind === "header" ? 5 : kind === "encoded prefix" ? offset - 1 : kind === "suffix" ? offset + 3 : f.input.length - 1;
      f.input[index] = f.input[index]! ^ 1;
    }
    await expect(f.run()).rejects.toThrow();
    expect(f.visible()).toEqual([]);
  });
  it("checks the original expansion and archive budgets during resume " + seekable, async () => {
    const f = await fixture("prefix-rle", seekable);
    const { checkpoint } = await f.run({ maxBatches: 1 });
    for (const options of [
      { maxDecodedArchiveBytes: checkpoint.decodedBytes - 1n },
      { maxArchiveBytes: checkpoint.nextByteOffset - 1n },
      { compression: "none" as const },
    ]) {
      await expect(importHistoricalArchive(f.source, f.root, { ...f.options, ...options }, f.store)).rejects.toThrow();
    }
    expect(f.batches).toHaveLength(1);
  });
}
it.each(["before", "after", "publish", "acknowledge"])("recovers after failure at %s without a duplicate write", async (when) => {
  const f = await fixture();
  const fail = () => {
    throw new Error("interrupted");
  };
  const store: ReconstructionStore = {
    ...f.store,
    commit(batch) {
      if (when === "before") fail();
      const result = f.store.commit(batch);
      if (when === "after") fail();
      return result;
    },
    publish(cp, root) {
      if (when === "publish") fail();
      const result = f.store.publish(cp, root);
      if (when === "acknowledge") fail();
      return result;
    },
  };
  await expect(f.run({}, store)).rejects.toThrow("interrupted");
  expect(f.visible()).toHaveLength(when === "acknowledge" ? 7 : 0);
  expect(f.frames).toHaveLength(when === "before" ? 0 : when === "after" ? 2 : 7);
  expect(await f.run()).toMatchObject({ status: "published" });
  expect(f.visible()).toHaveLength(7);
  expect(new Set(f.batches.map((b) => b.checkpoint.operationId)).size).toBe(4);
});
it.each(["commit", "publish"] as const)("fails closed on %s conflict", async (action) => {
  const f = await fixture();
  await expect(f.run({}, { ...f.store, [action]: () => "conflict" })).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(f.visible()).toHaveLength(0);
});
it("retains the last atomic head when cancelled during ingestion", async () => {
  const f = await fixture(),
    abortSignal = { aborted: false };
  const store: ReconstructionStore = {
    ...f.store,
    commit(batch) {
      const result = f.store.commit(batch);
      abortSignal.aborted = true;
      return result;
    },
  };
  await expect(importHistoricalArchive(f.source, f.root, { ...f.options, abortSignal }, store)).rejects.toThrowError(error("ABORTED"));
  expect(f.frames).toHaveLength(2);
  expect(f.visible()).toHaveLength(0);
  expect(await f.run()).toMatchObject({ status: "published", committedBatches: 3 });
});
it("rejects a stale independent head or changed root before opening a source", async () => {
  const f = await fixture();
  const first = await f.run({ maxBatches: 1 });
  await f.run({ maxBatches: 1 });
  f.offsets.length = 0;
  for (const expectedDigest of [first.checkpoint.digest, null, "bad"]) await expect(f.run({ expectedDigest })).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(importHistoricalArchive(f.source, { ...f.root, hash: "0".repeat(64) }, f.options, f.store)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(f.offsets).toEqual([]);
});
it.each([
  "compression",
  "catalogDigest",
  "manifestDigest",
  "lastIdentity",
  "previousFramePrefix",
  "generation",
  "previousDigest",
  "merkleFrontier",
  "globalFrontier",
  "partRecordCount",
  "nextByteOffset",
  "nextRecordOrdinal",
  "decodedBytes",
  "operationId",
  "digest",
  "contextHash",
  "partDigest",
  "archivePart",
  "schemaVersion",
  "extra",
])("rejects damaged checkpoint %s", async (field) => {
  const f = await fixture();
  await f.run({ maxBatches: 1 });
  const raw = parse(f.batches[0]!.bytes);
  raw[field] = "broken";
  await expect(decodeImportCheckpoint(encode(raw))).rejects.toThrow();
});
it.each(["offset", "counter", "prefix", "identity"] as const)("checks %s against the source even if the checksum is recomputed", async (field) => {
  const f = await fixture();
  await f.run({ maxBatches: 1 });
  const { checkpoint: cp } = f.batches[0]!;
  const change =
    field === "offset"
      ? { nextByteOffset: cp.nextByteOffset + 1n }
      : field === "counter"
        ? { decodedBytes: cp.decodedBytes + 1n }
        : field === "prefix"
          ? { previousFramePrefix: "ff".repeat(cp.previousFramePrefix.length / 2) }
          : { lastIdentity: (await (await fixture("none", true, 1)).run()).checkpoint.lastIdentity };
  const { bytes } = await sealImportCheckpoint({ ...cp, ...change }, resolveVerificationLimits());
  const publish = vi.fn(f.store.publish);
  await expect(f.run({}, { ...f.store, publish, load: () => ({ bytes, published: false }) })).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(publish).not.toHaveBeenCalled();
});
it("snapshots checkpoint input and rejects oversized and duplicate-key envelopes", async () => {
  const f = await fixture();
  const { checkpoint } = await f.run({ maxBatches: 1 });
  const bytes = f.batches[0]!.bytes;
  const copy = bytes.slice(),
    pending = decodeImportCheckpoint(copy);
  copy.fill(0);
  expect(await pending).toEqual(checkpoint);
  await expect(decodeImportCheckpoint(bytes, { maxCheckpointBytes: bytes.length - 1 })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  const duplicate = Buffer.from('{"schemaVersion":1,' + Buffer.from(bytes).toString().slice(1));
  await expect(decodeImportCheckpoint(duplicate)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});
