import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import {
  compressHistoricalArchive,
  computeMerkleRoot,
  createRecordIdentity,
  createSqliteCompressionStore,
  encodeHistoricalArchive,
  encodeHistoricalRecord,
  verifyHistoricalArchive,
  type CompressionStore,
  type HistoricalRecord,
} from "../src/index.js";

const hash = (n: number) => "1".repeat(31) + "123456789"[n]!;
const scope = {
  genesisHash: hash(1),
  programId: hash(2),
  commitment: "finalized",
  startSlot: 9n,
  endSlotExclusive: 11n,
  filterVersion: 1,
  orderingVersion: 1,
} as const;
const options = { treeId: "recover", scope, compression: "prefix-rle" } as const;
const rows: HistoricalRecord[] = Array.from({ length: 5 }, (_, i) => ({
  schemaVersion: 1,
  identity: createRecordIdentity({
    ...scope,
    blockHash: hash(3),
    slot: 10n,
    transactionIndex: i,
    transactionId: { transactionVersion: 2, scheme: "future", bytes: Uint8Array.of(i, 255) },
    instructionPath: [1],
  }),
  transactionBytes: Uint8Array.of(i, 9),
  executionMetadataBytes: new Uint8Array(300).fill(i),
}));
const open = (next: bigint) => rows.slice(Number(next));
const fail = (code = "STALE_CHECKPOINT") => expect.objectContaining({ name: "HistoryError", code });
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function database() {
  const dir = mkdtempSync(join(tmpdir(), "typehelm-compression-"));
  const path = join(dir, "parts.sqlite");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(path);
  cleanup.push(() => db.close());
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
  const store = createSqliteCompressionStore(db);
  const count = () => Number(db.prepare("SELECT count(*) AS n FROM typehelm_history_compression").get()!.n);
  return { store, db, count, path };
}
async function collect(source: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}

it("resumes at the first unsaved ordinal and exports the exact uninterrupted archive", async () => {
  const { store, count } = database();
  const expected = await computeMerkleRoot(rows, options);
  function* interrupted() {
    yield rows[0]!;
    yield rows[1]!;
    throw new Error("source interrupted");
  }
  await expect(compressHistoricalArchive(() => interrupted(), expected, options, store)).rejects.toThrowError("source interrupted");
  expect(count()).toBe(2);
  const resume = vi.fn(open);
  const result = await compressHistoricalArchive(resume, expected, { ...options, limits: { maxBatchRecords: 1 } }, store);
  expect(resume).toHaveBeenCalledWith(2n);
  expect(count()).toBe(5);
  expect(result.root).toEqual(expected);
  const direct = await collect(encodeHistoricalArchive(rows, options));
  expect(result.byteLength).toBe(BigInt(direct.length));
  expect(await collect(result.open())).toEqual(direct);
  const finished = await compressHistoricalArchive(resume, expected, options, store);
  expect(resume).toHaveBeenCalledOnce();
  expect(await verifyHistoricalArchive(finished.open(), expected, options)).toEqual({
    schemaVersion: 1,
    archiveIntegrity: "matched",
    root: expected,
    byteLength: result.byteLength,
  });
});

it("recovers cancellation and lost acknowledgements including the final part", async () => {
  const { store, count } = database();
  const expected = await computeMerkleRoot(rows, options);
  const signal = { aborted: false };
  const interrupted: CompressionStore = {
    ...store,
    async append(id, index, part) {
      const result = await store.append(id, index, part);
      if (index === 0n) signal.aborted = true;
      if (index === 4n) throw new Error("ack lost");
      return result;
    },
  };
  await expect(compressHistoricalArchive(open, expected, { ...options, abortSignal: signal }, interrupted)).rejects.toThrowError(fail("ABORTED"));
  expect(count()).toBe(1);
  const resume = vi.fn(open);
  await expect(compressHistoricalArchive(resume, expected, options, interrupted)).rejects.toThrowError("ack lost");
  expect(resume).toHaveBeenCalledWith(1n);
  expect(count()).toBe(5);
  const result = await compressHistoricalArchive(resume, expected, options, store);
  expect(resume).toHaveBeenCalledOnce();
  expect(await collect(result.open())).toEqual(await collect(encodeHistoricalArchive(rows, options)));
});

it("withholds the last part on bad evidence or extra rows and refuses a duplicate suffix", async () => {
  const { store, count } = database();
  const expected = await computeMerkleRoot(rows, options);
  const changed = { ...rows[4]!, transactionBytes: Uint8Array.of(4, 8) };
  await expect(compressHistoricalArchive(() => [...rows.slice(0, 4), changed], expected, options, store)).rejects.toThrowError(
    fail("ARCHIVE_INTEGRITY_MISMATCH"),
  );
  expect(count()).toBe(4);
  await expect(compressHistoricalArchive(() => rows.slice(3), expected, options, store)).rejects.toThrowError(fail("CONFLICTING_EVIDENCE"));
  await expect(compressHistoricalArchive(() => [rows[4]!, changed], expected, options, store)).rejects.toThrowError(fail("ARCHIVE_INTEGRITY_MISMATCH"));
  expect(count()).toBe(4);
  expect((await compressHistoricalArchive(open, expected, options, store)).root).toEqual(expected);
});

it("rechecks limits, detects missing or corrupted parts and never exports a corrupt footer", async () => {
  const { db, store } = database();
  const expected = await computeMerkleRoot(rows, options);
  const result = await compressHistoricalArchive(open, expected, options, store);
  const resume = vi.fn(open);
  for (const settings of [{ maxDecodedArchiveBytes: 500n }, { maxExpansionRatio: 1 }, { limits: { maxRecordBytes: 16, maxIdentifierBytes: 2 } }]) {
    await expect(compressHistoricalArchive(resume, expected, { ...options, ...settings }, store)).rejects.toThrowError(fail("LIMIT_EXCEEDED"));
  }
  await expect(compressHistoricalArchive(resume, expected, options, { ...store, nextIndex: () => 6n })).rejects.toThrowError(fail());
  db.exec("UPDATE typehelm_history_compression SET data=zeroblob(length(data)) WHERE ordinal='00000000000000000001'");
  await expect(collect(result.open())).rejects.toThrowError(fail());
  await expect(compressHistoricalArchive(resume, expected, options, store)).rejects.toThrowError(fail());
  db.exec("DELETE FROM typehelm_history_compression WHERE ordinal='00000000000000000001'");
  await expect(compressHistoricalArchive(resume, expected, options, store)).rejects.toThrowError(fail());
  expect(resume.mock.calls).toHaveLength(0);
});

it("deduplicates retries, rejects gaps and conflicts, and enforces durable SQLite settings", async () => {
  const { store, db, count } = database();
  const part = { bytes: Uint8Array.of(1, 2), digest: "a".repeat(64) };
  expect(await store.append("test", 1n, part)).toBe("conflict");
  expect(await store.append("test", 0n, part)).toBe("committed");
  expect(await store.append("test", 0n, part)).toBe("duplicate");
  expect(await store.append("test", 0n, { ...part, bytes: Uint8Array.of(0) })).toBe("conflict");
  expect(count()).toBe(1);
  expect(() => store.read("test", 0n, 1)).toThrowError(fail("LIMIT_EXCEEDED"));
  db.exec("PRAGMA synchronous=NORMAL");
  expect(() => store.append("test", 1n, part)).toThrowError(fail("INVALID_CHECKPOINT_STORE"));
});

it("keeps distinct roots isolated and handles empty archives", async () => {
  const { store, count } = database();
  for (const records of [[], rows.slice(0, 2), rows]) {
    const expected = await computeMerkleRoot(records, options);
    const result = await compressHistoricalArchive(() => records, expected, options, store);
    expect(await collect(result.open())).toEqual(await collect(encodeHistoricalArchive(records, options)));
  }
  expect(count()).toBe(7);
});

it.each(["before", "after"])("recovers when a writer process exits %s COMMIT", async (stage) => {
  const { path, store, count } = database();
  const frames = rows.map((row) => Buffer.from(encodeHistoricalRecord(row)).toString("hex"));
  const script = `
    import {DatabaseSync} from "node:sqlite";
    import {createSqliteCompressionStore,compressHistoricalArchive,computeMerkleRoot} from "${new URL("../dist/index.js", import.meta.url).href}";
    const db=new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA synchronous=FULL");
    const store=createSqliteCompressionStore({
      prepare:sql=>db.prepare(sql),
      exec:sql=>{
        if(sql==="COMMIT" && process.argv[2]==="before")process.exit(74);
        db.exec(sql);
        if(sql==="COMMIT" && process.argv[2]==="after")process.exit(75);
      }
    });
    const scope={...${JSON.stringify({ ...scope, startSlot: 0, endSlotExclusive: 0 })},startSlot:9n,endSlotExclusive:11n};
    const options={treeId:"recover",scope};
    const records=${JSON.stringify(frames)}.map(hex=>Buffer.from(hex,"hex"));
    await compressHistoricalArchive(()=>records,await computeMerkleRoot(records,options),options,store);
    process.exit(1);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, path, stage], { encoding: "utf8", timeout: 15000 });
  expect(child.status, child.stderr).toBe(stage === "before" ? 74 : 75);
  expect(count()).toBe(stage === "before" ? 0 : 1);
  const resume = vi.fn(open);
  const result = await compressHistoricalArchive(resume, await computeMerkleRoot(rows, options), options, store);
  expect(resume).toHaveBeenCalledWith(stage === "before" ? 0n : 1n);
  expect(await collect(result.open())).toEqual(await collect(encodeHistoricalArchive(rows, options)));
});
