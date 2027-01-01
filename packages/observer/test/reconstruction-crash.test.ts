import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { check, crash, emit, fixture, resume, start, status } from "./reconstruction-fixture.js";

it.each([
  ["before staged_frames", 0, 0, "import"],
  ["after staged_frames", 0, 0, "import"],
  ["after import_checkpoints", 0, 0, "import"],
  ["commit import_checkpoints", 2, 0, "import"],
  ["after published_snapshots", 3, 0, "import"],
  ["commit published_snapshots", 3, 0, "verification"],
  ["after coverage_slots", 3, 0, "verification"],
  ["after partition_heads", 3, 0, "verification"],
  ["after workflow1", 3, 0, "verification"],
  ["commit workflow1", 3, 2, "verification"],
  ["after workflow2", 3, 2, "verification"],
  ["before workflow3", 3, 3, "verification"],
  ["after workflow3", 3, 3, "finished"],
] as const)(
  "recovers the last complete generation on exit %s",
  async (point, imported, retrieved, phase) => {
    const f = await fixture(true);
    const command = start + " --partitions 2";
    await crash(f, command, point);
    const state = await f.run(status);
    expect(state.body).toMatchObject({ phase, importedRecords: String(imported), retrievedRecords: String(retrieved) });
    f.sql((db) => {
      for (const [table, count] of [
        ["staged_frames", imported],
        ["published_snapshots", Number(phase !== "import")],
        ["partition_heads", Math.ceil(retrieved / 2)],
        ["coverage_slots", Math.ceil(retrieved / 2)],
      ]) {
        expect(db.prepare("SELECT count(*) AS n FROM " + table).get()?.n, String(table)).toBe(count);
      }
    });
    const restored = await f.run(resume + " --expect-head " + state.body.operationId);
    const clean = await f.run(command.replace("work.db", "reference.db"));
    expect(clean.code).toBe(3);
    expect(restored.code).toBe(clean.code);
    expect(restored.body).toEqual({ ...clean.body, command: "resume-reconstruction" });
  },
  20000,
);

it.each(["partial receipt", "synced receipt", "before link", "after link"])(
  "publishes only complete receipts on exit %s",
  async (point) => {
    const f = await fixture();
    expect((await f.run(start)).code).toBe(3);
    await crash(f, emit, point);
    expect(existsSync(f.path("result.json"))).toBe(point === "after link");
    if (point !== "after link") expect((await f.run(emit)).code).toBe(0);
    expect((await f.run(check)).code).toBe(3);
    expect((await f.run(emit.replace("result.json", "reference.json"))).code).toBe(0);
    expect(f.read("result.json")).toEqual(f.read("reference.json"));
  },
  20000,
);
