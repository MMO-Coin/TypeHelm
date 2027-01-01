import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { encodeHistoricalRecord } from "../src/index.js";
import { createPagedRecoverySession as create, resumePagedRecovery as resume } from "../src/recoveryApi.js";
import { openCoverageEnvelope, sealCoverageEnvelope } from "../src/checkpoint.js";
import { defaultVerificationLimits } from "../src/limits.js";
import { error } from "./coverage-fixture.js";
import { pagedFixture } from "./paged-fixture.js";

it.each(["before page", "after page", "after directory", "before head", "after head", "corrupt write"])("survives an interruption %s", async (mode) => {
  const { expected, options, store, records, slots } = pagedFixture();
  const initial = await create(expected, options);
  await initial.processBatch([records[0]!]);
  const old = await initial.commitProgress();
  const active = await resume(expected, options, old.digest);
  const write = store.write.bind(store),
    commit = store.commit.bind(store);
  store.write = async (key, data) => {
    if (mode === "before page") throw Error(mode);
    if (mode === "corrupt write") data.fill(0);
    await write(key, data);
    if ((mode === "after page" && data[3] === 80) || (mode === "after directory" && data[3] === 68)) throw Error(mode);
  };
  store.commit = async (change) => {
    if (mode === "before head") throw Error(mode);
    const ack = await commit(change);
    if (mode === "after head") throw Error(mode);
    return ack;
  };
  const attempt = async () => {
    await active.processBatch([records[3]!, records[6]!]);
    await active.commitProgress();
  };
  await expect(attempt()).rejects.toThrow();
  store.write = write;
  store.commit = commit;
  const generation = mode === "after head" ? 2n : 1n;
  const cold = await resume(expected, options, (h) => h.generation === generation);
  expect(cold.getRecoverySummary()).toMatchObject({ retrievedRecords: generation === 2n ? 3n : 1n, nextPosition: 1n });
  if (mode.endsWith("head")) {
    await expect(active.processBatch([])).rejects.toThrowError(error("STALE_CHECKPOINT"));
    const saved = await active.commitProgress();
    expect(saved.generation).toBe(2n);
    expect((await active.commitProgress()).digest).toBe(saved.digest);
    expect(slots.get(0)!.every(Boolean)).toBe(true);
  } else expect(active.getRecoverySummary().dirty).toBe(false);
});

it("selects a previous valid slot only when authenticated and never rolls back on missing linked data", async () => {
  const { expected, options, objects, slots, records } = pagedFixture();
  const session = await create(expected, options);
  await session.processBatch([records[0]!]);
  const first = await session.commitProgress();
  await session.processBatch([records[4]!]);
  const second = await session.commitProgress();
  const good = slots.get(0)!;
  slots.set(0, [good[0], good[1]!.slice(0, 8)]);
  await expect(resume(expected, options, second.digest)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  expect((await resume(expected, options, first.digest)).getRecoverySummary().readyRecords).toBe(1n);
  slots.set(0, good);
  objects.delete(second.root!);
  await expect(resume(expected, options, second.digest)).rejects.toThrowError(error("STALE_CHECKPOINT"));
  await expect(resume(expected, options, first.digest)).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it.each(["context", "counters", "lineage", "version", "slot", "page"])("rejects %s corruption even with approval", async (mode) => {
  const { expected, options, slots, records, objects } = pagedFixture();
  const session = await create(expected, options);
  await session.processBatch([records[0]!]);
  await session.commitProgress();
  await session.processBatch([records[4]!]);
  await session.commitProgress();
  const [a, b] = slots.get(0)!;
  const env = await openCoverageEnvelope(b!, defaultVerificationLimits);
  const body = JSON.parse(env!.payload);
  if (mode === "context") body[1] = "0".repeat(64);
  if (mode === "lineage") body[3] = "0".repeat(64);
  if (mode === "counters") body[6] = "3";
  if (mode === "version") body[0] = "THPC/3";
  if (mode === "page") for (const bytes of objects.values()) if (bytes[3] === 80) bytes.fill(0);
  const changed = await sealCoverageEnvelope(JSON.stringify(body), defaultVerificationLimits);
  slots.set(0, mode === "slot" ? [b, a] : [a, changed.bytes]);
  await expect(resume(expected, options, () => true)).rejects.toThrowError(error(mode === "version" ? "UNSUPPORTED_SCHEMA" : "STALE_CHECKPOINT"));
});

it("rejects a head swapped during authentication", async () => {
  const { expected, options, slots, records } = pagedFixture();
  const session = await create(expected, options);
  await session.processBatch([records[0]!]);
  const saved = await session.commitProgress();
  await expect(
    resume(expected, options, (h) => {
      slots.set(0, [null, null]);
      return h.digest === saved.digest;
    }),
  ).rejects.toThrowError(error("STALE_CHECKPOINT"));
});

it.each(["before", "after"])("reopens from disk after process exit %s the head switch", (phase) => {
  const { records } = pagedFixture(2);
  const dir = mkdtempSync(join(tmpdir(), "paged-process-"));
  try {
    const worker = `
    import {createPagedRecoverySession,resumePagedRecovery} from "./dist/recoveryApi.js";
    import {createFilesystemPagedStore} from "./dist/adapters/filesystem.js";
    import {decodeHistoricalRecord,createVerificationPolicy,resolveExpectedCoverage,validateManifest} from "./dist/index.js";
    const [directory,step,frames,pin]=process.argv.slice(1);
    const rows=JSON.parse(frames).map(f=>decodeHistoricalRecord(Buffer.from(f,"hex")));
    const {genesisHash,programId,blockHash}=rows[0].identity;
    const scope={genesisHash,programId,startSlot:10n,endSlotExclusive:11n,commitment:"finalized",filterVersion:1,orderingVersion:1};
    const manifest=validateManifest({schemaVersion:1,manifestRef:"process",scope,expectedRecords:2n,ranges:[{status:"available",startSlot:10n,endSlotExclusive:11n,evidenceRef:"block",blocks:[
      {slot:10n,parentSlot:9n,blockHash,previousBlockhash:"1".repeat(32),expectedRecords:2n,identities:rows.map(r=>r.identity)}
    ]}]});
    const coverage=resolveExpectedCoverage(manifest,()=>true);
    const store=createFilesystemPagedStore(directory);
    const options={partitionCount:1,partitionId:0,evidenceRef:"test",store,paged:{store},policy:createVerificationPolicy(scope,{requireInclusion:false,requireExecutionEvidence:false,requireIndependentEvidence:false})};
    if(step==="init"){
      const session=await createPagedRecoverySession(coverage,options);
      await session.processBatch([rows[0]]);
      console.log((await session.commitProgress()).digest);
    }else if(step==="inspect"){
      const session=await resumePagedRecovery(coverage,options,h=>h.digest===pin||h.previousDigest===pin);
      console.log(String(session.getRecoverySummary().readyRecords));
    }else{
      const session=await resumePagedRecovery(coverage,{...options,store:{...store,commit(change){
        if(step==="after")store.commit(change);
        process.exit(79);
      }}},pin);
      await session.processBatch([rows[1]]);
      await session.commitProgress();
    }`;
    const frames = JSON.stringify(records.map((r) => Buffer.from(encodeHistoricalRecord(r)).toString("hex")));
    const run = (step: string, pin = "") =>
      spawnSync(process.execPath, ["--input-type=module", "-e", worker, dir, step, frames, pin], {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        encoding: "utf8",
        timeout: 15000,
      });
    const first = run("init");
    expect(first.status, first.stderr).toBe(0);
    const pin = first.stdout.trim();
    const interrupted = run(phase, pin);
    expect(interrupted.status, interrupted.stderr).toBe(79);
    const check = run("inspect", pin);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout.trim()).toBe(phase === "before" ? "1" : "2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
