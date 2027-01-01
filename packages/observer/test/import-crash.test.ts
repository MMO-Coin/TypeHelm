import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createReconstructionStore } from "../src/reconstructionState.js";

let dir: string, file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "observer-import-"));
  file = join(dir, "state.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const cwd = fileURLToPath(new URL("../", import.meta.url));
// Stop the actual child with a live write transaction or just after SQLite
// commits. No finally block or test harness gets to roll it back.
const child = `
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {computeMerkleRoot,encodeHistoricalArchive,createRecordIdentity,decodeHistoricalRecord} from "@typehelm/history";
import {importHistoricalArchive} from "@typehelm/history/reconstruction";
import {createReconstructionStore} from "./dist/reconstructionState.js";
const [file,stage,compression]=process.argv.slice(1);
const record=decodeHistoricalRecord(Buffer.from(JSON.parse(readFileSync("../history/test/fixtures/canonical-record-v1.json","utf8"))[0].hex,"hex"));
const {slot,genesisHash,programId}=record.identity;
const scope={startSlot:slot,endSlotExclusive:slot+1n,programId,genesisHash,commitment:"finalized",orderingVersion:1,filterVersion:1};
const opts={treeId:"crash",scope,compression,limits:{maxBatchRecords:2}};
const records=Array.from({length:5},(_,transactionIndex)=>({...record,identity:createRecordIdentity({...record.identity,transactionIndex})}));
const root=await computeMerkleRoot(records,opts);
const chunks=[];
for await(const chunk of encodeHistoricalArchive(records,opts))chunks.push(chunk);
const data=Buffer.concat(chunks);
const db=new DatabaseSync(file);
db.exec("PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;CREATE TABLE IF NOT EXISTS frames(ordinal TEXT PRIMARY KEY,frame BLOB NOT NULL,checksum TEXT NOT NULL) WITHOUT ROWID;CREATE TABLE IF NOT EXISTS observer(id INTEGER PRIMARY KEY);CREATE TABLE IF NOT EXISTS results(ordinal TEXT PRIMARY KEY);");
function crash(){process.exit(77);}
const store=createReconstructionStore(db,()=>{
 db.exec("INSERT INTO observer VALUES(1)");
 if(stage==="during-publication")crash();
});
if(stage==="during-commit"){
 db.function("stop_process",crash);
 db.exec("CREATE TEMP TRIGGER stop_batch AFTER INSERT ON import_checkpoints BEGIN SELECT stop_process(); END;");
}
const result=await importHistoricalArchive({seekable:true,openPart:(_,offset)=>data.subarray(Number(offset))},root,opts,{
 ...store,
 commit(batch){const result=store.commit(batch);if(stage==="after-commit")crash();return result;},
 publish(cp,root){const result=store.publish(cp,root);if(stage==="after-publication")crash();return result;}
});
console.log(JSON.stringify({root:result.root.hash,generation:String(result.checkpoint.generation),committed:result.committedBatches}));
db.close();
`;
function run(stage: string, codec = "prefix-rle", expected = 0) {
  const p = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", child, file, stage, codec], { cwd, encoding: "utf8", timeout: 20000 });
  expect(p.status, p.stderr).toBe(expected);
  return expected === 0 ? JSON.parse(p.stdout) : null;
}
function inspect() {
  const db = new DatabaseSync(file);
  try {
    const size = (name: string) => db.prepare("SELECT COUNT(*) AS n FROM " + name).get()!.n;
    return [size("staged_frames"), size("import_checkpoints"), size("published_snapshots"), size("frames"), size("observer"), size("results")];
  } finally {
    db.close();
  }
}
for (const codec of ["none", "prefix-rle"]) {
  it.each([
    { stage: "during-commit", state: [0, 0, 0, 0, 0, 0], remaining: 3 },
    { stage: "after-commit", state: [2, 1, 0, 0, 0, 0], remaining: 2 },
    { stage: "during-publication", state: [5, 1, 0, 0, 0, 0], remaining: 0 },
    { stage: "after-publication", state: [0, 1, 1, 5, 1, 0], remaining: 0 },
  ])(codec + " recovers from child exit $stage", ({ stage, state, remaining }) => {
    run(stage, codec, 77);
    expect(inspect()).toEqual(state);
    const restored = run("resume", codec);
    expect(restored).toMatchObject({ generation: "3", committed: remaining });
    expect(inspect()).toEqual([0, 1, 1, 5, 1, 0]);
    expect(run("repeat", codec)).toEqual({ ...restored, committed: 0 });
    expect(inspect()).toEqual([0, 1, 1, 5, 1, 0]);
  });
}
it.each([
  "UPDATE import_checkpoints SET body=zeroblob(30)",
  "UPDATE import_checkpoints SET generation='4'",
  "UPDATE archive_parts SET codec='none'",
  "UPDATE reconstruction_runs SET root_hash='stale'",
  "UPDATE staged_frames SET frame=zeroblob(3)",
])("rejects corrupted durable state %s", (sql) => {
  run("after-commit", "prefix-rle", 77);
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
    const store = createReconstructionStore(db);
    expect(() => {
      store.load(1 << 20);
      store.readFrame(0n, 1 << 20);
    }).toThrowError(expect.objectContaining({ code: "STALE_CHECKPOINT" }));
  } finally {
    db.close();
  }
  expect(inspect()).toEqual([2, 1, 0, 0, 0, 0]);
});
it("rejects extra staged rows before publication", () => {
  run("during-publication", "prefix-rle", 77);
  const db = new DatabaseSync(file);
  try {
    db.exec("INSERT INTO staged_frames SELECT '00000000000000000005',frame,checksum FROM staged_frames LIMIT 1");
  } finally {
    db.close();
  }
  run("resume", "prefix-rle", 1);
  expect(inspect()).toEqual([6, 1, 0, 0, 0, 0]);
});
it("leaves legacy tables and previously verified results intact", () => {
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "CREATE TABLE frames(id INTEGER);INSERT INTO frames VALUES(8);CREATE TABLE observer(id INTEGER);INSERT INTO observer VALUES(9);CREATE TABLE results(id INTEGER);INSERT INTO results VALUES(10);",
    );
    expect(createReconstructionStore(db).load(1 << 20)).toBeNull();
    expect(db.prepare("SELECT frames.id AS a,observer.id AS b,results.id AS c FROM frames,observer,results").get()).toEqual({ a: 8, b: 9, c: 10 });
  } finally {
    db.close();
  }
});
