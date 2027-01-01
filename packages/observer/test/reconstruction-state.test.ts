import { existsSync, unlinkSync } from "node:fs";
import { expect, it } from "vitest";
import { json } from "../src/config.js";
import { fixture, start, resume, status, other, emit, online, rpc } from "./reconstruction-fixture.js";

it.each([1, 2, 3])("resumes after %i new durable batches and preserves the uninterrupted commitment", async (batches) => {
  const f = await fixture();
  const first = await f.run(start + " --partitions 2 --max-batches " + batches);
  expect(first).toMatchObject({
    code: 4,
    body: {
      status: "paused",
      phase: batches === 3 ? "verification" : "import",
      partitionCount: 2,
      importedRecords: batches === 1 ? "2" : "3",
      retrievedRecords: batches === 3 ? "2" : "0",
    },
  });
  const saved = await f.run(status + " --expect-head " + first.body.operationId);
  expect(saved.body).toEqual({ ...first.body, command: "reconstruction-status" });
  const restored = await f.run(resume + " --expect-head " + first.body.operationId);
  expect(restored).toMatchObject({ code: 3, body: { phase: "finished", retrievedRecords: "3", partitionCount: 2 } });
  const clean = await f.run(start.replace("work.db", "clean.db") + " --partitions 2");
  expect(restored.body).toEqual({ ...clean.body, command: "resume-reconstruction" });
  expect((await f.run(resume)).body).toEqual(restored.body);
  expect((await f.run(status + " --expect-head " + first.body.operationId)).code).toBe(1);
  f.sql((db) => {
    expect(db.prepare("SELECT count(*) AS n FROM staged_frames").get()?.n).toBe(3);
    expect(db.prepare("SELECT count(*) AS n FROM partition_heads").get()?.n).toBe(2);
  });
});
it("survives actual process termination after publication and before the RPC response", async () => {
  const f = await fixture();
  let stop = true;
  const a = await rpc(false, () => {
    if (stop) {
      stop = false;
      f.stop();
    }
  });
  const b = await rpc();
  const env = { FIRST: a.url, SECOND: b.url };
  const interrupted = await f.run(start + online, env);
  expect(interrupted.code).not.toBe(0);
  expect(stop).toBe(false);
  expect(await f.run(status)).toMatchObject({ code: 0, body: { phase: "verification", retrievedRecords: "0", importedRecords: "3" } });
  expect(await f.run(resume + online, env)).toMatchObject({ code: 0, body: { status: "verified", readyRecords: "3" } });
});
it("rolls back a slot, summary and ordinal together on a failed publication", async () => {
  const f = await fixture();
  expect((await f.run(start + " --max-batches 2")).code).toBe(4);
  f.sql((db) => db.exec("CREATE TRIGGER stop_batch BEFORE UPDATE ON workflow BEGIN SELECT RAISE(ABORT,'interrupted'); END;"));
  expect((await f.run(resume)).code).toBe(1);
  f.sql((db) => {
    for (const table of ["partition_heads", "coverage_slots"]) expect(db.prepare("SELECT count(*) AS n FROM " + table).get()?.n).toBe(0);
    db.exec("DROP TRIGGER stop_batch");
  });
  expect((await f.run(resume)).code).toBe(3);
});
it("requires existing reconstruction state to resume", async () => {
  const f = await fixture();
  for (const command of [resume, status, emit]) expect((await f.run(command)).code).toBe(2);
  expect(existsSync(f.path("work.db"))).toBe(false);
});
it("requires a new destination for reconstruct and preserves existing state", async () => {
  const f = await fixture();
  const paused = await f.run(start + " --max-batches 1 --expect-head new");
  expect((await f.run(start)).code).toBe(2);
  expect((await f.run(status)).body.operationId).toBe(paused.body.operationId);
});
it("keeps legacy v1 scans and v2 reconstruction databases separate", async () => {
  const f = await fixture();
  const old = " --config pin.json --manifest manifest.json --state work.db";
  expect((await f.run("verify-history --archive history.thar" + old + " --max-batches 1")).code).toBe(4);
  for (const command of [status, resume, emit]) expect(await f.run(command)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  expect((await f.run("resume" + old)).code).toBe(3);
  expect((await f.run(start.replace("work.db", "new.db"))).code).toBe(3);
  expect((await f.run("status --state new.db")).code).toBe(1);
  expect((await f.run("resume" + old.replace("work.db", "new.db"))).code).toBe(1);
  f.sql((db) => expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(1));
});
it.each(["--partitions 4", "--expect-head " + other])("rejects changed resume settings %s", async (option) => {
  const f = await fixture();
  const first = await f.run(start + " --max-batches 3");
  expect(await f.run(resume + " " + option)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  expect((await f.run(status)).body.operationId).toEqual(first.body.operationId);
});
it.each([{ limits: { maxBatchRecords: 1 } }, { maxArchiveRecords: "100" }, { reconstructionLimits: { maxReceiptBytes: 8192 } }])(
  "binds saved progress to the effective limits %o",
  async (updates) => {
    const f = await fixture();
    await f.run(start + " --max-batches 1");
    f.put("trust.json", json({ ...f.trust, ...updates }));
    expect(await f.run(resume)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  },
);
it.each([
  "UPDATE workflow SET checksum='bad'",
  "UPDATE partition_heads SET checksum='bad'",
  "UPDATE coverage_slots SET checksum='bad'",
  "UPDATE staged_frames SET checksum='bad'",
  "UPDATE import_checkpoints SET checksum='bad'",
  "DELETE FROM published_snapshots",
  "DELETE FROM partition_heads",
  "DELETE FROM coverage_slots",
])("rejects damaged state on resume and export %s", async (statement) => {
  const f = await fixture();
  expect((await f.run(start)).code).toBe(3);
  f.sql((db) => db.exec(statement));
  expect((await f.run(resume)).code).toBe(1);
  expect((await f.run(emit)).code).toBe(1);
  expect(existsSync(f.path("result.json"))).toBe(false);
});
it("reports local progress without external inputs after a pause", async () => {
  const f = await fixture();
  const first = await f.run(start + " --max-batches 1");
  unlinkSync(f.path("trust.json"));
  unlinkSync(f.path("bundle/archives/part-000001.thar"));
  expect((await f.run(status)).body.operationId).toBe(first.body.operationId);
});
it("rechecks a staged prefix against the supplied bundle on resume", async () => {
  const f = await fixture();
  const first = await f.run(start + " --max-batches 1");
  const part = "bundle/archives/part-000001.thar";
  const bytes = f.read(part);
  bytes[0] = 0;
  f.put(part, bytes);
  expect((await f.run(resume)).code).toBe(1);
  expect((await f.run(status)).body.operationId).toBe(first.body.operationId);
});
