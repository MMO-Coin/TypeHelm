import { expect, it } from "vitest";
import { importHistoricalArchive, reconstructGlobalMerkle, type SavedGlobalFrontier } from "../src/reconstructionApi.js";
import { fixture } from "./import-fixture.js";
import { coordinated } from "./global-merkle-fixture.js";
import { error } from "./coverage-fixture.js";

const interruption = new Error("storage interrupted");

for (const codec of ["none", "prefix-rle"] as const) {
  for (const seek of [true, false]) {
    it.each(["before stage", "before commit", "lost commit ack", "before publish", "lost publish ack"])(
      codec + " seek=" + seek + " recovers %s",
      async (point) => {
        const f = await fixture(codec, seek);
        const previous = await f.run({ maxBatches: 1 });
        const first = f.frames.map((frame) => frame.slice());
        await expect(
          f.run(
            { expectedDigest: previous.checkpoint.digest },
            {
              ...f.store,
              async commit(batch) {
                if (point === "before stage") throw interruption;
                if (point === "before commit") {
                  const staged = batch.frames.map((frame) => frame.slice());
                  expect(staged).toHaveLength(2);
                  expect(f.visible()).toEqual([]);
                  throw interruption;
                }
                const result = await f.store.commit(batch);
                if (point === "lost commit ack") throw interruption;
                return result;
              },
              async publish(cp, root) {
                expect(f.visible()).toEqual([]);
                if (point === "before publish") throw interruption;
                await f.store.publish(cp, root);
                throw interruption;
              },
            },
          ),
        ).rejects.toBe(interruption);
        const count = point.includes("publish") ? 7 : point === "lost commit ack" ? 4 : 2;
        expect(f.frames).toHaveLength(count);
        expect(f.frames.slice(0, 2)).toEqual(first);
        expect(f.visible()).toHaveLength(point === "lost publish ack" ? 7 : 0);
        const head = f.batches.at(-1)!.checkpoint;
        expect(head.nextRecordOrdinal).toBe(BigInt(count));
        if (count === 2) expect(head).toEqual(previous.checkpoint);
        const result = await f.run({ expectedDigest: head.digest });
        expect(result).toMatchObject({ status: "published", root: f.root });
        expect(f.visible()).toHaveLength(7);
        expect(f.batches.map((b) => b.checkpoint.generation)).toEqual([1n, 2n, 3n, 4n]);
        expect(await f.run()).toMatchObject({ checkpoint: result.checkpoint, committedBatches: 0 });
      },
    );
  }
}

it.each([1, 3, 7, 12])("closes an interrupted compressed input %i bytes into the next frame", async (bytes) => {
  const f = await fixture("prefix-rle", false);
  const { checkpoint } = await f.run({ maxBatches: 1 });
  let closed = false;
  const source = {
    seekable: false as const,
    *openPart() {
      try {
        yield f.input.subarray(0, Number(checkpoint.nextByteOffset) + bytes);
      } finally {
        closed = true;
      }
    },
  };
  await expect(importHistoricalArchive(source, f.root, f.options, f.store)).rejects.toThrowError(error("INVALID_ARCHIVE"));
  expect(closed).toBe(true);
  expect(f.visible()).toEqual([]);
  expect(f.batches).toHaveLength(1);
  expect((await f.run({ expectedDigest: checkpoint.digest })).status).toBe("published");
});

it.each([2, 3, 5, 7])("keeps the previous frontier when write %i fails", async (generation) => {
  const f = await coordinated();
  const pins = { ...f.pins, verificationLimits: { maxBatchRecords: 2 } };
  let saved: SavedGlobalFrontier | undefined;
  await expect(
    reconstructGlobalMerkle(f.source, pins, {
      onCheckpoint(cp, bytes) {
        if (cp.generation === BigInt(generation)) {
          bytes.fill(0);
          throw interruption;
        }
        saved = { bytes, digest: cp.digest };
      },
    }),
  ).rejects.toBe(interruption);
  expect(saved).toBeDefined();
  const resumed = await reconstructGlobalMerkle(f.source, pins, { resume: saved! });
  expect(resumed).toEqual(await reconstructGlobalMerkle(f.source, pins));
  expect(resumed.root).toEqual(f.pins.expectedRoot);
  f.c.close();
});

it.each([4n, 7n, 10n])("discards a partial Merkle batch when the frame at %s changes", async (position) => {
  const f = await coordinated();
  const pins = { ...f.pins, verificationLimits: { maxBatchRecords: 3 } };
  const source = {
    ...f.source,
    readPartitionFrame(id: number, p: bigint) {
      return f.source.readPartitionFrame(id, p === position ? p + 1n : p);
    },
  };
  const saved: SavedGlobalFrontier[] = [];
  try {
    await expect(
      reconstructGlobalMerkle(source, pins, {
        onCheckpoint(cp, bytes) {
          saved.push({ digest: cp.digest, bytes });
        },
      }),
    ).rejects.toMatchObject({ code: "ARCHIVE_INTEGRITY_MISMATCH", details: { field: "partitionFrame" } });
    expect(saved).toHaveLength(Number((position - 1n) / 3n));
    const recovered = await reconstructGlobalMerkle(f.source, pins, { resume: saved.at(-1)! });
    expect(recovered).toEqual(await reconstructGlobalMerkle(f.source, pins));
  } finally {
    f.c.close();
  }
});
