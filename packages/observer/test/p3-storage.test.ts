import { it, expect } from "vitest";
import { readdirSync, truncateSync, writeFileSync } from "node:fs";
import { pack, unpack } from "../src/frameChunks.js";
import { preflight } from "../src/storagePreflight.js";
import { fixture, start, resume, status, crash, emit, check } from "./reconstruction-fixture.js";
it("validates binary offsets and partial chunks before returning bounded frames", () => {
  const data = pack(0n, [Buffer.of(4), Buffer.of(3, 1)], 128);
  expect(unpack(data, 0n, 2)(1, 2)).toEqual(Uint8Array.of(3, 1));
  expect(() => unpack(data, 0n, 2)(1, 1)).toThrow();
  for (const i of [0, 4, 12, 16, 20, 24]) {
    const copy = Buffer.from(data);
    copy[i] = copy[i]! ^ 1;
    expect(() => unpack(copy, 0n, 2)).toThrow();
  }
  expect(() => preflight(".", 1n << 63n)).toThrow();
});
const mode = " --storage v3";
it("publishes files exactly once and detects changed chunks on full replay", async () => {
  const f = await fixture();
  expect((await f.run(start + mode + " --max-batches 1")).code).toBe(4);
  const dir = f.path("work.db.chunks");
  writeFileSync(f.path("work.db.chunks/" + "a".repeat(64) + ".pending"), "partial");
  const done = await f.run(resume + mode);
  expect(done.code, JSON.stringify(done)).toBe(3);
  expect((await f.run(status)).code).not.toBe(0);
  expect((await f.run(status + mode)).code).toBe(0);
  expect((await f.run(emit + mode)).code).toBe(0);
  expect((await f.run(check + mode)).code).toBe(3);
  const files = readdirSync(dir);
  expect(files.every((k) => /^[0-9a-f]{64}$/.test(k))).toBe(true);
  f.sql((db) => {
    expect(db.prepare("select count(*) as n from staged_frames").get()?.n).toBe(0);
    expect(db.prepare("select count(*) as n from frame_chunks").get()?.n).toBe(files.length);
  });
  truncateSync(f.path("work.db.chunks/" + files[0]), 5);
  expect((await f.run(resume + mode)).code).toBe(1);
}, 30000);
it("recovers a sealed orphan after rollback of the head transaction", async () => {
  const f = await fixture();
  await crash(f, start + mode, "after import_checkpoints");
  expect((await f.run(resume + mode)).code).toBe(3);
}, 30000);
