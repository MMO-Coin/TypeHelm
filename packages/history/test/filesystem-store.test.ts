import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createFilesystemCoverageStore } from "../src/adapters/filesystem.js";
import { CoveragePersistence, type CoverageStore } from "../src/recoveryApi.js";
import { createCoverage, getCoverageSummary } from "../src/coverage.js";
import { cursorFixture, cursorOptions as options, signaturePolicy } from "./cursor-fixture.js";
import { error } from "./coverage-fixture.js";

const roots: string[] = [];
function directory() {
  const root = mkdtempSync(join(tmpdir(), "typehelm-coverage-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("reopens committed coverage and replaces only the older name", async () => {
  const root = directory();
  const { tracker, check, expected } = cursorFixture();
  const db = new CoveragePersistence(tracker, options, createFilesystemCoverageStore(root));
  let head = await db.load();
  for (const i of [0, 3, 4, 2, 1]) {
    await check(i);
    head = await (await db.begin(head)).commit();
  }
  expect(readdirSync(root).sort()).toEqual(["coverage-0-0.json", "coverage-0-1.json"]);
  const fresh = createCoverage(expected, { policy: signaturePolicy });
  const reopened = new CoveragePersistence(fresh, options, createFilesystemCoverageStore(root));
  expect(await reopened.recover((saved) => saved.digest === head!.digest)).toEqual(head);
  expect(getCoverageSummary(fresh).complete).toBe(true);
  expect(() => createFilesystemCoverageStore(root).load(0, 8)).toThrowError(error("LIMIT_EXCEEDED"));
});

it("refuses nonregular storage paths and invalid partition IDs", async () => {
  const root = directory();
  const store = createFilesystemCoverageStore(root);
  mkdirSync(join(root, "coverage-0-0.json"));
  expect(() => store.load(0, 1024)).toThrowError(error("INVALID_CHECKPOINT_STORE"));
  expect(() => store.load("../external" as unknown as number, 1024)).toThrowError(error("INVALID_CHECKPOINT_STORE"));
});

it("checks predecessor bytes again at publication after a second handle commits", async () => {
  const root = directory();
  const { tracker, check } = cursorFixture();
  const a = new CoveragePersistence(tracker, options, createFilesystemCoverageStore(root));
  const b = new CoveragePersistence(tracker, options, createFilesystemCoverageStore(root));
  await check(1);
  const first = await a.begin(null);
  const retry = await b.begin(null);
  const head = await first.commit();
  expect(await retry.commit()).toEqual(head);
  await check(0);
  const pending = await a.begin(head);
  const path = join(root, "coverage-0-0.json");
  const original = readFileSync(path);
  writeFileSync(path, original.subarray(0, 32));
  await expect(pending.commit()).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect(readdirSync(root)).toEqual(["coverage-0-0.json"]);
});

// Terminate a separate writer without unwinding its stack. Patch only the
// child's fs calls, leaving the parent reader and production code untouched.
it.each(["partial-write", "before-sync", "before-rename", "after-rename", "after-commit"])(
  "reopens a consistent generation after process exit at %s",
  async (stage) => {
    const root = directory();
    const { tracker, expected, check } = cursorFixture();
    const original = createFilesystemCoverageStore(root);
    await check(0);
    const prior = await (await new CoveragePersistence(tracker, options, original).begin(null)).commit();
    await check(1);
    let exit: number | null = null;
    const writer: CoverageStore = {
      load: original.load,
      commit(change) {
        const script = `
        import fs from "node:fs";
        import {createFilesystemCoverageStore} from "${new URL("../dist/adapters/filesystem.js", import.meta.url).href}";
        const [dir,stage]=process.argv.slice(1);
        const store=createFilesystemCoverageStore(dir);
        const bytes=fs.readFileSync(0);
        const expected=store.load(0,1048576);
        const write=fs.writeFileSync, rename=fs.renameSync;
        const stop=()=>process.exit(77);
        if(stage==="partial-write") fs.writeFileSync=(fd,buf)=>{write(fd,buf.subarray(0,37));stop()};
        if(stage==="before-sync") fs.fsyncSync=stop;
        fs.renameSync=(from,to)=>{
          if(stage==="before-rename")stop();
          rename(from,to);
          if(stage==="after-rename")stop();
        };
        await store.commit({partitionId:0,slot:1,maxBytes:1048576,expected,bytes});
        stop();
      `;
        const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, root, stage], { input: change.bytes, timeout: 15000 });
        if (child.status !== 77) throw new Error(child.stderr.toString() || String(child.error));
        exit = child.status;
        throw new Error("writer exited");
      },
    };
    const pending = await new CoveragePersistence(tracker, options, writer).begin(prior);
    await expect(pending.commit()).rejects.toThrow("writer exited");
    expect(exit).toBe(77);
    const fresh = createCoverage(expected, { policy: signaturePolicy });
    const reopened = new CoveragePersistence(fresh, options, createFilesystemCoverageStore(root));
    const visible = stage === "after-rename" || stage === "after-commit";
    const recovered = await reopened.recover(() => true);
    expect(recovered).toEqual(visible ? pending.checkpoint : prior);
    expect(getCoverageSummary(fresh).verifiedRecords).toBe(visible ? 2n : 1n);
    const retry = await new CoveragePersistence(tracker, options, original).begin(recovered);
    expect(await retry.commit()).toEqual(pending.checkpoint);
    expect(readdirSync(root).some((name) => name.endsWith(".tmp"))).toBe(false);
  },
);

it("recovers the prior generation after on-disk damage and safely republishes", async () => {
  const root = directory();
  const { tracker, check, expected } = cursorFixture();
  const store = createFilesystemCoverageStore(root);
  const db = new CoveragePersistence(tracker, options, store);
  await check(0);
  const first = await (await db.begin(null)).commit();
  await check(2);
  const second = await (await db.begin(first)).commit();
  const path = join(root, "coverage-0-1.json");
  const bytes = readFileSync(path);
  bytes[bytes.length - 10] = 33;
  writeFileSync(path, bytes);
  const fresh = createCoverage(expected, { policy: signaturePolicy });
  const reopened = new CoveragePersistence(fresh, options, createFilesystemCoverageStore(root));
  await expect(reopened.recover((h) => h.digest === second.digest)).rejects.toThrowError(error("MISSING_EVIDENCE"));
  expect(await reopened.recover((h) => h.digest === first.digest)).toEqual(first);
  expect(await (await db.begin(first)).commit()).toEqual(second);
});
