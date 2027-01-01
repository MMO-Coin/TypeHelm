import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, copyFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect } from "vitest";
import { validateManifest, computeMerkleRoot, resolveExpectedCoverage, encodeHistoricalArchive } from "@typehelm/history";
import { createArchiveCatalog, writePagedManifest } from "@typehelm/history/reconstruction";
import { buildExample } from "../examples/archive.ts";
import block from "../examples/signed-block.json" with { type: "json" };
import { localBundleSource } from "../src/bundle.js";
import { digest, json } from "../src/config.js";

const cli = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const clean: (() => void)[] = [];
afterEach(() => {
  while (clean.length) clean.pop()!();
});
export const common = " --config trust.json --bundle bundle --state work.db";
export const start = "reconstruct" + common;
export const resume = "resume-reconstruction" + common;
export const status = "reconstruction-status --state work.db";
export const emit = "export-receipt" + common + " --output result.json";
export const check = "verify-receipt" + common + " --receipt result.json";
export const online = " --rpc one=FIRST --rpc two=SECOND";
export const other = "a".repeat(64);
export async function fixture(paged = false, variant?: "empty" | "unknown" | "sparse" | "multipart") {
  const dir = mkdtempSync(join(tmpdir(), "observer-reconstruction-"));
  clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = (name: string) => join(dir, name);
  const put = (name: string, body: string | Uint8Array) => writeFileSync(path(name), body);
  const read = (name: string) => readFileSync(path(name));
  const { root, records } = await buildExample(dir);
  const pin = JSON.parse(read("pin.json").toString());
  mkdirSync(path("bundle/archives"), { recursive: true });
  copyFileSync(path("history.thar"), path("bundle/archives/part-000001.thar"));
  if (paged) {
    mkdirSync(path("bundle/indexes"));
    const snapshot = validateManifest(JSON.parse(read("manifest.json").toString()));
    const pages = await writePagedManifest(snapshot, (id, bytes) => put("bundle/indexes/" + id + ".json", bytes), { pageSize: 1 });
    put("bundle/indexes/index.json", pages.index);
    pin.manifestSha256 = pages.indexSha256;
  } else copyFileSync(path("manifest.json"), path("bundle/manifest.json"));
  if (variant) {
    const original = JSON.parse(read("manifest.json").toString());
    if (variant === "empty") {
      const range = original.ranges[0];
      range.status = "verified-empty";
      original.expectedRecords = range.blocks[0].expectedRecords = "0";
      delete range.blocks[0].identities;
    } else if (variant === "unknown") {
      original.scope.endSlotExclusive = "12";
      original.ranges.push({ status: "unknown", startSlot: "11", endSlotExclusive: "12" });
      original.expectedRecords = null;
    }
    const snapshot = validateManifest(original);
    const coverage = resolveExpectedCoverage(snapshot, () => true);
    const options = { treeId: root.treeId, scope: snapshot.scope, coverage };
    const selected = variant === "empty" ? [] : variant === "sparse" ? [records[0]!, records[2]!] : records;
    const groups = variant === "multipart" ? [selected.slice(0, 1), selected.slice(1)] : [selected];
    for (const [i, group] of groups.entries()) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of encodeHistoricalArchive(group, { ...options, compression: i ? "prefix-rle" : "none" })) chunks.push(chunk);
      put("bundle/archives/part-00000" + (i + 1) + ".thar", Buffer.concat(chunks));
    }
    delete pin.compression;
    pin.scope = original.scope;
    pin.root = await computeMerkleRoot(selected, options);
    pin.manifestSha256 = digest(json(original));
    put("bundle/manifest.json", json(original));
  }
  const catalog = await createArchiveCatalog(await localBundleSource(path("bundle")), {
    treeId: root.treeId,
    partCount: variant === "multipart" ? 2 : 1,
    manifestKind: paged ? "paged" : "inline",
  });
  put("bundle/catalog.json", catalog.bytes);
  const trust = { ...pin, manifestDigest: catalog.catalog.manifestDigest, catalogDigest: catalog.catalogDigest };
  put("trust.json", json(trust));
  function sql(action: (db: DatabaseSync) => void, name = "work.db") {
    const db = new DatabaseSync(path(name));
    try {
      action(db);
    } finally {
      db.close();
    }
  }
  let child: ChildProcess;
  function run(command: string, env: Record<string, string> = {}) {
    return new Promise<{ code: number | null; body: Record<string, unknown>; stdout: string; stderr: string }>((resolve, reject) => {
      child = spawn(process.execPath, ["--no-warnings", cli, ...command.split(" ")], { cwd: dir, env: { ...process.env, ...env }, timeout: 20000 });
      let stdout = "",
        stderr = "";
      child.stdout!.on("data", (part) => (stdout += part));
      child.stderr!.on("data", (part) => (stderr += part));
      child.on("error", reject);
      child.on("close", (code) => {
        try {
          resolve({ code, body: JSON.parse(stdout || stderr || "{}"), stdout, stderr });
        } catch {
          reject(new Error(stdout + stderr));
        }
      });
    });
  }
  return { path, put, read, trust, run, sql, stop: () => child.kill("SIGKILL") };
}
// Loaded only by the interrupted CLI. Exit inside the actual write so neither
// the CLI's finally blocks nor its explicit transaction rollback can run.
const preload = String.raw`
const fs = require("node:fs");
const db = require("node:sqlite").DatabaseSync.prototype;
const {prepare, exec} = db;
const stop = point => { if(process.env.STOP_AT === point) process.exit(77); };
let pending, updates = 0;
db.prepare = function(sql, ...args) {
  const stmt = prepare.call(this, sql, ...args);
  const table = /^(?:INSERT(?: OR REPLACE)? INTO|UPDATE) (staged_frames|import_checkpoints|published_snapshots|coverage_slots|partition_heads|workflow)\b/i.exec(sql.trim())?.[1];
  if (!table || (table === "workflow" && !sql.startsWith("UPDATE"))) return stmt;
  const run = stmt.run;
  stmt.run = function(...values) {
    const point = table === "workflow" ? "workflow" + (++updates) : table;
    stop("before " + point);
    const result = run.apply(this, values);
    pending = point;
    stop("after " + point);
    return result;
  };
  return stmt;
};
db.exec = function(sql, ...args) {
  const result = exec.call(this, sql, ...args);
  if (sql === "COMMIT") {
    stop("commit " + pending);
    pending = undefined;
  }
  return result;
};
const {writeFileSync, fsyncSync, linkSync} = fs;
fs.writeFileSync = function(fd, bytes, ...args) {
  if (typeof fd === "number" && process.env.STOP_AT === "partial receipt") {
    writeFileSync(fd, bytes.subarray(0, Math.floor(bytes.length/2)));
    process.exit(77);
  }
  return writeFileSync(fd, bytes, ...args);
};
fs.fsyncSync = fd => { fsyncSync(fd); stop("synced receipt"); };
fs.linkSync = (...args) => { stop("before link"); linkSync(...args); stop("after link"); };
require("node:module").syncBuiltinESMExports();
`;

export async function crash(f: Awaited<ReturnType<typeof fixture>>, command: string, point: string) {
  f.put("interrupt.cjs", preload);
  const result = await f.run(command, { NODE_OPTIONS: "--require=./interrupt.cjs", STOP_AT: point });
  expect(result.code, result.stderr + result.stdout).toBe(77);
}
export async function rpc(disagree = false, beforeBlock?: () => void) {
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const { method, id } = JSON.parse(data);
    calls.push(method);
    if (method === "getBlock") beforeBlock?.();
    const copy = structuredClone(block);
    if (disagree) Object.assign(copy.transactions[1]!.meta, { err: "AccountNotFound" });
    const result = method === "getGenesisHash" ? "1".repeat(31) + "2" : method === "getSlot" ? 11 : copy;
    res.end(json({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  clean.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing test port");
  return { url: "http://127.0.0.1:" + address.port + "/secret-endpoint?token=private-value", calls };
}
