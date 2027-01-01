import { expect, it } from "vitest";
import { importArchiveBundle, importHistoricalArchive } from "../src/reconstructionApi.js";
import { fixture, memory } from "./import-fixture.js";
import { bundle, path } from "./bundle-fixture.js";
import { error } from "./coverage-fixture.js";

it.each([true, false])("rejects an extra uncommitted ordinal before publication (seek=%s)", async (seek) => {
  const f = await fixture("prefix-rle", seek);
  await f.run({ maxBatches: 4 });
  f.frames.push(f.frames[0]!);
  await expect(f.run()).rejects.toMatchObject({ code: "STALE_CHECKPOINT", details: { field: "trailingFrame" } });
  expect(f.visible()).toEqual([]);
  f.frames.pop();
  expect((await f.run()).status).toBe("published");
});

it.each([
  ["nextRecordOrdinal", "02"],
  ["nextByteOffset", "-1"],
  ["decodedBytes", "18446744073709551616"],
  ["generation", 2],
  ["lastIdentity", null],
  ["archivePart", -1],
  ["previousFramePrefix", "ff"],
  ["globalFrontier", null],
] as const)("rejects malformed saved %s before opening the next part", async (field, value) => {
  const f = await fixture();
  await f.run({ maxBatches: 1 });
  const saved = f.batches[0]!.bytes;
  const body = JSON.parse(Buffer.from(saved).toString());
  expect(body[field]).not.toEqual(value);
  body[field] = value;
  f.offsets.length = 0;
  await expect(f.run({}, { ...f.store, load: () => ({ published: false, bytes: Buffer.from(JSON.stringify(body)) }) })).rejects.toThrowError(
    error("STALE_CHECKPOINT"),
  );
  expect(f.offsets).toEqual([]);
  expect(f.visible()).toEqual([]);
  expect(f.batches).toHaveLength(1);
});

it.each([
  ["decoded length", 0, 0xffffffff, "LIMIT_EXCEEDED"],
  ["prefix", 4, 0xffffffff, "INVALID_ARCHIVE"],
  ["empty payload", 8, 0, "INVALID_ARCHIVE"],
  ["stored length", 8, 0xffffffff, "INVALID_ARCHIVE"],
] as const)("rejects compressed %s without pulling a payload or replacing the head", async (_, offset, value, code) => {
  const f = await fixture("prefix-rle", false);
  const { checkpoint } = await f.run({ maxBatches: 1 });
  const start = Number(checkpoint.nextByteOffset);
  const bytes = Buffer.from(f.input.subarray(0, start + 12));
  bytes.writeUInt32LE(value, start + offset);
  let closed = false;
  const source = {
    seekable: false as const,
    *openPart() {
      try {
        yield bytes;
        throw new Error("unexpected payload read");
      } finally {
        closed = true;
      }
    },
  };
  await expect(importHistoricalArchive(source, f.root, f.options, f.store)).rejects.toThrowError(error(code));
  expect(closed).toBe(true);
  expect(f.batches.at(-1)!.checkpoint).toEqual(checkpoint);
  expect(f.visible()).toEqual([]);
});

it.each(["missing", "truncated", "swapped", "footer"])("keeps an earlier part private when the next part is %s", async (mode) => {
  const b = await bundle(["none", "prefix-rle"], true);
  const f = memory();
  const { checkpoint } = await importArchiveBundle(b.source, b.options, f.store, { maxBatches: 1 });
  const part = b.files.get(path(1))!;
  if (mode === "missing") b.files.delete(path(1));
  else if (mode === "truncated") b.files.set(path(1), part.slice(0, -1));
  else if (mode === "swapped") b.files.set(path(1), b.files.get(path(0))!);
  else {
    const copy = Uint8Array.from(part);
    copy[copy.length - 1] = copy.at(-1)! ^ 1;
    b.files.set(path(1), copy);
  }
  const code = mode === "missing" || mode === "truncated" ? "INVALID_ARCHIVE" : "ARCHIVE_INTEGRITY_MISMATCH";
  await expect(importArchiveBundle(b.source, b.options, f.store)).rejects.toThrowError(error(code));
  expect(f.batches).toHaveLength(1);
  expect(f.visible()).toEqual([]);
  b.files.set(path(1), part);
  expect(await importArchiveBundle(b.source, b.options, f.store, { expectedDigest: checkpoint.digest })).toMatchObject({
    status: "published",
    root: b.options.expectedRoot,
  });
});
