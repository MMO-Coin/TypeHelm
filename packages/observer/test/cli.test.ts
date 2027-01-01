import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, it, expect } from "vitest";
import {
  computeMerkleRoot,
  createRecordIdentity,
  encodeHistoricalArchive,
  encodeRecordIdentity,
  validateManifest,
  resolveExpectedCoverage,
  type HistoricalRecord,
} from "@typehelm/history";

const cli = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
it("advertises all legacy and reconstruction commands and the established exit codes", () => {
  const help = execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  for (const name of [
    "verify-archive",
    "verify-history",
    "resume",
    "status",
    "verify-manifest",
    "verify-bundle",
    "reconstruct",
    "resume-reconstruction",
    "reconstruction-status",
    "export-receipt",
    "verify-receipt",
    "compare",
  ])
    expect(help).toContain("  " + name + " ");
  expect(help).toContain("0 success, 1 failed, 2 usage/config, 3 blocked, 4 paused, 130 interrupted");
});
const clean: (() => void)[] = [];
afterEach(() => {
  while (clean.length) clean.pop()!();
});
const hash = (i: number) => "1".repeat(31) + "123456789"[i]!;
const scope = {
  genesisHash: hash(1),
  programId: hash(2),
  startSlot: 10n,
  endSlotExclusive: 11n,
  commitment: "finalized",
  orderingVersion: 1,
  filterVersion: 1,
} as const;
const keys = generateKeyPairSync("ed25519");
function row(i: number): HistoricalRecord {
  const message = Buffer.concat([
    Buffer.of(1, 0, 1, 2),
    keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32),
    Buffer.alloc(31),
    Buffer.of(2),
    Buffer.alloc(32, 5),
    Buffer.of(1, 1, 1, 0, 1, i),
  ]);
  const signature = sign(null, message, keys.privateKey);
  return {
    schemaVersion: 1,
    identity: createRecordIdentity({
      ...scope,
      slot: 10n,
      blockHash: hash(4),
      transactionIndex: i,
      instructionPath: [0],
      transactionId: { transactionVersion: "legacy", scheme: "ed25519", bytes: signature },
    }),
    transactionBytes: Buffer.concat([Buffer.of(1), signature, message]),
    executionMetadataBytes: Uint8Array.of(0, i),
  };
}
const rows = Array.from({ length: 5 }, (_, i) => row(i));
const json = (v: unknown) => JSON.stringify(v, (_, item) => (typeof item === "bigint" ? String(item) : item));
async function fixture(compression: "prefix-rle" | "none" = "prefix-rle", records = rows, manifest = false) {
  const window = { ...scope, endSlotExclusive: (records.at(-1)?.identity.slot ?? 10n) + 1n };
  const dir = mkdtempSync(join(tmpdir(), "observer-cli-"));
  clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name: string, data: Uint8Array | string) => writeFileSync(join(dir, name), data);
  const snapshot = json({
    schemaVersion: 1,
    scope,
    manifestRef: "authenticated",
    expectedRecords: String(records.length),
    ranges: [
      {
        startSlot: "10",
        endSlotExclusive: "11",
        status: "available",
        evidenceRef: "block",
        blocks: [
          {
            slot: "10",
            blockHash: hash(4),
            previousBlockhash: hash(3),
            parentSlot: "9",
            expectedRecords: String(records.length),
            identities: records.map((record) => Buffer.from(encodeRecordIdentity(record.identity)).toString("hex")),
          },
        ],
      },
    ],
  });
  const options = {
    treeId: "test",
    scope: window,
    compression,
    ...(manifest ? { coverage: resolveExpectedCoverage(validateManifest(JSON.parse(snapshot)), () => true) } : {}),
  };
  const root = await computeMerkleRoot(records, options);
  const config = {
    schemaVersion: 1,
    root,
    scope: window,
    limits: { maxBatchRecords: 2 },
    ...(manifest ? { manifestSha256: createHash("sha256").update(snapshot).digest("hex") } : {}),
  };
  put("pin.json", json(config));
  put("manifest.json", snapshot);
  const chunks: Uint8Array[] = [];
  for await (const chunk of encodeHistoricalArchive(records, options)) chunks.push(chunk);
  const archive = Buffer.concat(chunks);
  put("archive", archive);
  function run(command: string, env: Record<string, string> = {}) {
    return new Promise<{ code: number | null; body: Record<string, unknown>; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--no-warnings", cli, ...command.split(" ")], { cwd: dir, env: { ...process.env, ...env }, timeout: 15000 });
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (part) => (stdout += part));
      child.stderr.on("data", (part) => (stderr += part));
      child.on("error", reject);
      child.on("close", (code) => {
        try {
          resolve({ code, body: JSON.parse(stdout || stderr), stderr });
        } catch {
          reject(new Error(stdout + stderr));
        }
      });
    });
  }
  return { dir, put, run, archive, config };
}
const verify = "verify-archive --archive archive --config pin.json";
const start = "verify-history --archive archive --config pin.json --state state.db";
const resume = "resume --config pin.json --state state.db";

it.each(["none", "prefix-rle"] as const)("checks a %s archive offline and refuses tampering", async (codec) => {
  const { run, archive, put } = await fixture(codec);
  expect(await run(verify)).toMatchObject({
    code: 0,
    body: { status: "verified", archiveIntegrity: "matched", coverage: { status: "unknown" }, root: { leafCount: "5" } },
  });
  archive[archive.length - 1] = archive[archive.length - 1]! ^ 1;
  put("archive", archive);
  expect(await run(verify)).toMatchObject({ code: 1, body: { code: "ARCHIVE_INTEGRITY_MISMATCH" } });
  expect(await run(start)).toMatchObject({ code: 1, body: { code: "ARCHIVE_INTEGRITY_MISMATCH" } });
  expect(await run(resume)).toMatchObject({ code: 2, body: { code: "MISSING_ARCHIVE" } });
});

it("replays the last durable batch and skips already committed results without the archive", async () => {
  const { dir, run } = await fixture();
  const first = await run(start + " --max-batches 1 --expect-head new");
  expect(first).toMatchObject({ code: 4, body: { nextIndex: "2", status: "paused", totals: { validSignatures: "2", blocked: "2" } } });
  expect(await run("status --state state.db")).toMatchObject({ code: 0, body: { operationId: first.body.operationId, nextIndex: "2" } });
  const uninterrupted = await run(start.replace("state.db", "other.db"));
  unlinkSync(join(dir, "archive"));
  expect(await run(resume + " --expect-head new")).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  const end = await run(resume + " --expect-head " + first.body.operationId);
  expect(end).toMatchObject({
    code: 3,
    body: {
      committedBatches: 2,
      operationId: uninterrupted.body.operationId,
      status: "blocked",
      nextIndex: "5",
      totals: { validSignatures: "5", blocked: "5", ready: "0" },
    },
  });
  expect(await run(resume)).toMatchObject({ code: 3, body: { committedBatches: 0, operationId: end.body.operationId } });
  const db = new DatabaseSync(join(dir, "state.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT count(*) AS n FROM results").get()?.n).toBe(5);
  } finally {
    db.close();
  }
});

it("rejects stale snapshots, different batch settings and damaged replay frames", async () => {
  const { dir, run, config, put } = await fixture();
  expect((await run(start + " --max-batches 1")).code).toBe(4);
  for (const changed of [
    { ...config, root: { ...config.root, hash: "f".repeat(64) } },
    { ...config, limits: { maxBatchRecords: 3 } },
  ]) {
    put("pin.json", json(changed));
    expect(await run(resume)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  }
  put("pin.json", json(config));
  const db = new DatabaseSync(join(dir, "state.db"));
  try {
    const frame = Buffer.from(db.prepare("SELECT frame FROM frames ORDER BY ordinal LIMIT 1").get()!.frame as Uint8Array);
    frame[frame.length - 1] = 9;
    db.prepare("UPDATE frames SET frame=? WHERE ordinal=?").run(frame, "0".repeat(20));
  } finally {
    db.close();
  }
  expect(await run(resume)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
});

it("requires a separately pinned manifest and reports empty archives without claiming coverage", async () => {
  const { run, put } = await fixture("none", rows, true);
  expect((await run(verify)).code).toBe(2);
  expect(await run(verify + " --manifest manifest.json")).toMatchObject({ code: 0, body: { coverage: { status: "complete", expectedRecords: "5" } } });
  put("manifest.json", "{}");
  expect((await run(verify + " --manifest manifest.json")).code).toBe(2);
  const empty = await fixture("none", []);
  expect(await empty.run(start)).toMatchObject({ code: 0, body: { coverage: { status: "unknown" }, nextIndex: "0", operationId: null } });
  expect((await empty.run(resume)).code).toBe(0);
});

it("keeps explicit missing records blocking even when the total is unknown", async () => {
  const { run, put } = await fixture("none", []);
  const window = { ...scope, endSlotExclusive: 12n };
  const snapshot = json({
    schemaVersion: 1,
    manifestRef: "partial",
    scope: window,
    expectedRecords: null,
    ranges: [
      { startSlot: 10n, endSlotExclusive: 11n, status: "unavailable" },
      {
        startSlot: 11n,
        endSlotExclusive: 12n,
        status: "missing",
        evidenceRef: "index",
        blocks: [{ slot: 11n, parentSlot: 10n, blockHash: hash(5), previousBlockhash: hash(4), expectedRecords: 3n }],
      },
    ],
  });
  const options = { treeId: "partial", scope: window, coverage: resolveExpectedCoverage(validateManifest(JSON.parse(snapshot)), () => true) };
  const root = await computeMerkleRoot([], options);
  put("manifest.json", snapshot);
  put("pin.json", json({ schemaVersion: 1, scope: window, root, manifestSha256: createHash("sha256").update(snapshot).digest("hex") }));
  const chunks: Uint8Array[] = [];
  for await (const chunk of encodeHistoricalArchive([], options)) chunks.push(chunk);
  put("archive", Buffer.concat(chunks));
  const coverage = { status: "unknown", expectedRecords: null, missingRecords: "3" };
  const flags = " --manifest manifest.json";
  expect(await run(verify + flags)).toMatchObject({ code: 0, body: { archiveIntegrity: "matched", coverage } });
  for (const cmd of [start, resume]) {
    expect(await run(cmd + flags)).toMatchObject({ code: 3, body: { status: "blocked", coverage } });
  }
  expect(await run("status --state state.db")).toMatchObject({ code: 0, body: { status: "blocked", coverage } });
});

it("fails closed on unsupported flags, ambiguous input and oversized archives", async () => {
  const { run, put, config } = await fixture();
  for (const suffix of [" --wallet secret", " --archive twice", " --rpc a=NODE", " --bad", " extra"]) expect((await run(verify + suffix)).code).toBe(2);
  put("pin.json", json(config).replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'));
  expect(await run(verify)).toMatchObject({ code: 2, body: { code: "INVALID_JSON" } });
  put("pin.json", json({ ...config, maxArchiveBytes: "50" }));
  expect(await run(verify)).toMatchObject({ code: 1, body: { code: "LIMIT_EXCEEDED" } });
});

async function rpc(block: unknown, interrupt?: (slot: number) => boolean, status = 200, blockBody?: (body: string) => string) {
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const msg = JSON.parse(body);
    requests.push(msg.method);
    response.statusCode = status;
    if (msg.method === "getBlock" && interrupt?.(msg.params[0])) return;
    const result = msg.method === "getGenesisHash" ? scope.genesisHash : msg.method === "getSlot" ? 15 : block;
    const bodyText = json({ jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "getBlock" && blockBody) {
      // Stream without Content-Length so the client must enforce the byte cap.
      response.write(blockBody(bodyText));
      response.end();
    } else response.end(bodyText);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  clean.push(() => server.close());
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return { url: "http://127.0.0.1:" + address.port + "/private-api-key", requests };
}
const block = {
  blockhash: hash(4),
  previousBlockhash: hash(3),
  parentSlot: 9,
  transactions: rows.map((r) => ({ version: "legacy", transaction: [Buffer.from(r.transactionBytes).toString("base64"), "base64"], meta: { err: null } })),
};
it("gets genuine reader evidence from two explicit groups and binds the endpoint to resume", async () => {
  const { run, dir } = await fixture();
  const a = await rpc(block),
    b = await rpc(block);
  const flags = " --rpc first=RPC_A --rpc second=RPC_B";
  const env = { RPC_A: a.url, RPC_B: b.url };
  expect((await run(start + flags, { RPC_A: a.url, RPC_B: a.url })).code).toBe(2);
  const result = await run(start + flags, env);
  expect(result).toMatchObject({ code: 0, body: { status: "complete", totals: { ready: "5", verifiedInclusions: "5", successfulExecutions: "5" } } });
  for (const server of [a, b]) expect(server.requests).toEqual(["getGenesisHash", "getSlot", "getBlock"]);
  expect(readFileSync(join(dir, "state.db")).includes("private-api-key")).toBe(false);
  expect((await run(resume + flags, env)).body.committedBatches).toBe(0);
  const changed = await run(resume + flags, { ...env, RPC_A: a.url + "changed" });
  expect(changed).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  expect(changed.stderr.includes("private-api-key")).toBe(false);
});

const three = " --rpc first=RPC_A --rpc second=RPC_B --rpc third=RPC_C";

it("keeps an uncommitted snapshot recoverable after ambiguous and oversized minority responses", async () => {
  const { run, put, config, dir } = await fixture();
  put(
    "pin.json",
    json({
      ...config,
      limits: { maxIdentifierBytes: 64, maxBatchRecords: 2, maxRecordBytes: 1024, maxBatchBytes: 2048, maxCheckpointBytes: 4096, maxInFlightBytes: 4096 },
    }),
  );
  const a = await rpc(block),
    b = await rpc(block);
  let rewrite = (text: string) => text;
  const c = await rpc(block, undefined, 200, (body) => rewrite(body));
  const env = { RPC_A: a.url, RPC_B: b.url, RPC_C: c.url };
  for (const mutate of [
    (text: string) => text.replace('"result":', '"resu\\u006ct":null,"result":'),
    (text: string) => text.replace('"err":null', '"err":"failed","err":null'),
    (text: string) => text.replace('"err":null', '"extra":' + "[".repeat(65) + "0" + "]".repeat(65) + ',"err":null'),
    (text: string) => text + " ".repeat(4097),
  ]) {
    rewrite = mutate;
    const failure = await run(start + three, env);
    expect(failure).toMatchObject({ code: 1, body: { code: "RPC_FAILED" } });
    expect(failure.stderr.includes("private-api-key")).toBe(false);
    expect(await run("status --state state.db")).toMatchObject({ body: { nextIndex: "0", operationId: null, agreement: { agreed: "0", disputed: "0" } } });
  }
  rewrite = (text) => text;
  expect(await run(resume + three, env)).toMatchObject({ code: 0, body: { agreement: { agreed: "5" } } });
  expect(readFileSync(join(dir, "state.db")).includes("private-api-key")).toBe(false);
});
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function replaceProgress(dir: string, change: (progress: Record<string, unknown>) => void) {
  const db = new DatabaseSync(join(dir, "state.db"));
  try {
    const progress = JSON.parse(String(db.prepare("SELECT progress FROM observer").get()?.progress));
    change(progress);
    const body = json(progress);
    db.prepare("UPDATE observer SET progress=?, checksum=?").run(body, digest(body));
  } finally {
    db.close();
  }
}

it("continues a staged H0.13 online scan and keeps its original replay format", async () => {
  const { run, dir, config } = await fixture();
  const a = await rpc(block),
    b = await rpc(block),
    down = await rpc(null, undefined, 503);
  const env = { RPC_A: a.url, RPC_B: b.url };
  const flags = " --rpc first=RPC_A --rpc second=RPC_B";
  // Stage the verified archive without committing a batch. Recreate the
  // old context using its pinned field order and the two original URLs.
  expect((await run(start + " --rpc down=RPC_D", { RPC_D: down.url })).code).toBe(1);
  const { schemaVersion, algorithm, treeId, contextHash, hash, leafCount } = config.root;
  const pinned = { schemaVersion, algorithm, treeId, contextHash, hash, leafCount };
  const sources = [
    ["RPC_A", "first", digest(a.url)],
    ["RPC_B", "second", digest(b.url)],
  ];
  replaceProgress(dir, (progress) => {
    delete progress.agreement;
    progress.sourceRef = digest(json(["observer-v1", pinned, sources, 2, 4 * 1024 * 1024]));
  });
  expect(await run(resume + flags + " --min-sources 3", env)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  expect(await run(resume + flags + " --max-batches 1", env)).toMatchObject({ code: 4, body: { nextIndex: "2" } });
  const result = await run(resume + flags, env);
  expect(result).toMatchObject({ code: 0, body: { totals: { ready: "5" }, committedBatches: 2 } });
  expect(Object.hasOwn(result.body, "agreement")).toBe(false);
});

it("rejects inconsistent agreement counts even with a valid progress checksum", async () => {
  const { run, dir } = await fixture();
  const a = await rpc(block);
  expect((await run(start + " --rpc first=RPC_A", { RPC_A: a.url })).code).toBe(3);
  replaceProgress(dir, (progress) => {
    const agreement = progress.agreement as { providers: { available: string }[] };
    agreement.providers[0]!.available = "4";
  });
  expect(await run("status --state state.db")).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
});

it("replays a three-group checkpoint in any flag order and counts each record once", async () => {
  const { run } = await fixture();
  const a = await rpc(block),
    b = await rpc(block),
    c = await rpc(block);
  const env = { RPC_A: a.url, RPC_B: b.url, RPC_C: c.url };
  expect(await run(start + three + " --min-sources 3 --max-batches 1", env)).toMatchObject({
    code: 4,
    body: { agreement: { agreed: "2", minIndependentSources: 3 } },
  });
  expect(await run(resume + three, env)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  expect(a.requests).toHaveLength(3);
  const end = await run(resume + " --min-sources 3 --rpc third=RPC_C --rpc second=RPC_B --rpc first=RPC_A", env);
  expect(end).toMatchObject({
    code: 0,
    body: {
      agreement: {
        agreed: "5",
        disputed: "0",
        insufficient: "0",
        providers: [
          { sourceId: "RPC_A", available: "5" },
          { sourceId: "RPC_B", available: "5" },
          { sourceId: "RPC_C", available: "5" },
        ],
      },
    },
  });
  expect((await run("status --state state.db")).body.agreement).toEqual(end.body.agreement);
});

it("persists a minority execution conflict and refuses a changed replay", async () => {
  const { run, dir } = await fixture();
  const changed = { ...block, transactions: block.transactions.map((tx) => ({ ...tx, meta: { err: "failed" as string | null } })) };
  const a = await rpc(block),
    b = await rpc(block),
    c = await rpc(changed);
  const env = { RPC_A: a.url, RPC_B: b.url, RPC_C: c.url };
  expect(await run(start + three, env)).toMatchObject({
    code: 3,
    body: { agreement: { disputed: "5", agreed: "0", conflicts: { execution: "5" } }, totals: { blocked: "5", verifiedInclusions: "5" } },
  });
  const db = new DatabaseSync(join(dir, "state.db"), { readOnly: true });
  try {
    const saved = db.prepare("SELECT finding FROM results LIMIT 1").get();
    expect(JSON.parse(String(saved?.finding))).toMatchObject({
      result: {
        sourceAgreement: "disputed",
        sourceReport: {
          conflicts: ["execution"],
          providers: [
            { sourceId: "RPC_A", execution: "successful" },
            { sourceId: "RPC_B", execution: "successful" },
            { sourceId: "RPC_C", execution: "failed" },
          ],
        },
      },
    });
  } finally {
    db.close();
  }
  for (const tx of changed.transactions) tx.meta.err = null;
  expect(await run(resume + three, env)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  expect((await run("status --state state.db")).body.agreement).toMatchObject({ disputed: "5" });
});

it("reports outages separately and never counts related endpoints twice", async () => {
  const { run } = await fixture();
  const a = await rpc(block),
    b = await rpc(block),
    c = await rpc(null, undefined, 503);
  const env = { RPC_A: a.url, RPC_B: b.url, RPC_C: c.url };
  expect(await run(start + three, env)).toMatchObject({
    code: 0,
    body: { agreement: { agreed: "5", providers: [{ available: "5" }, { available: "5" }, { unreachable: "5" }] } },
  });
  expect(await run(start.replace("state.db", "related.db") + three.replace("second=", "first="), env)).toMatchObject({
    code: 3,
    body: { agreement: { insufficient: "5", disputed: "0" }, totals: { blocked: "5" } },
  });
  expect(await run(start.replace("state.db", "down.db") + " --rpc third=RPC_C", env)).toMatchObject({ code: 1, body: { code: "PROVIDER_UNAVAILABLE" } });
});

it("rejects invalid thresholds and duplicate origins before sending requests", async () => {
  const { run } = await fixture();
  const a = await rpc(block);
  for (const flags of [" --min-sources 3", " --rpc one=RPC_A --min-sources 1", " --rpc one=RPC_A --min-sources 5", " --rpc one=RPC_A --rpc two=RPC_B"]) {
    expect((await run(start + flags, { RPC_A: a.url, RPC_B: a.url.replace("127.0.0.1", "localhost") })).code).toBe(2);
  }
  expect(a.requests).toHaveLength(0);
});

it("keeps null RPC slots blocked and reads no endpoint before archive verification", async () => {
  const { run, put, archive } = await fixture();
  const server = await rpc(null);
  const flags = " --rpc provider=RPC_A",
    env = { RPC_A: server.url };
  put("archive", archive.subarray(0, -1));
  expect((await run(start + flags, env)).code).toBe(1);
  expect(server.requests).toHaveLength(0);
  put("archive", archive);
  expect(await run(start + flags, env)).toMatchObject({ code: 3, body: { totals: { blocked: "5", verifiedInclusions: "0" } } });
});

it("resumes after an abrupt process exit between finalized slots", async () => {
  const twoSlots = rows.map((row, i) => (i < 2 ? row : { ...row, identity: { ...row.identity, slot: 11n, blockHash: hash(5) } }));
  const { dir, run } = await fixture("prefix-rle", twoSlots);
  let interrupted = false;
  const server = await rpc(null, (slot) => {
    if (slot !== 11 || interrupted) return false;
    interrupted = child.kill("SIGKILL");
    return interrupted;
  });
  const flags = " --rpc reader=RPC_A",
    env = { RPC_A: server.url };
  const child = spawn(process.execPath, ["--no-warnings", cli, ...(start + flags).split(" ")], { cwd: dir, env: { ...process.env, ...env }, timeout: 15000 });
  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", () => resolve());
  });
  expect(interrupted).toBe(true);
  expect(await run("status --state state.db")).toMatchObject({ body: { nextIndex: "2", status: "paused" } });
  expect(await run(resume + flags, env)).toMatchObject({ code: 3, body: { nextIndex: "5", committedBatches: 2, totals: { blocked: "5" } } });
});

it("rejects damaged counters and never repurposes an unrelated SQLite file", async () => {
  const { dir, run } = await fixture();
  const file = join(dir, "state.db");
  const other = new DatabaseSync(file);
  other.exec("CREATE TABLE unrelated(value TEXT)");
  other.close();
  const original = readFileSync(file);
  expect(await run(start)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  expect(readFileSync(file)).toEqual(original);
  unlinkSync(file);
  expect((await run(start + " --max-batches 1")).code).toBe(4);
  const db = new DatabaseSync(file);
  try {
    db.exec("UPDATE observer SET progress='{}'");
  } finally {
    db.close();
  }
  for (const cmd of ["status --state state.db", resume]) expect(await run(cmd)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
});
