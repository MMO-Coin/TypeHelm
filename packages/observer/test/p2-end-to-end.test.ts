import { generateKeyPairSync, sign } from "node:crypto";
import { expect, it } from "vitest";
import { computeMerkleRoot, createRecordIdentity, encodeHistoricalArchive, resolveExpectedCoverage, validateManifest } from "@typehelm/history";
import { createArchiveCatalog, encodeCoverageManifest } from "@typehelm/history/reconstruction";
import { localBundleSource } from "../src/bundle.js";
import { digest, json } from "../src/config.js";
import { check, crash, emit, fixture, online, resume, rpc, start, status } from "./reconstruction-fixture.js";

it("D • terminates inside a compressed import and resumes the previous durable ordinal exactly once", { timeout: 120000 }, async () => {
  const f = await fixture();
  const count = 4097;
  const template = JSON.parse(f.read("manifest.json").toString());
  const { scope } = validateManifest(template);
  const block = template.ranges[0].blocks[0];
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const prefix = Buffer.concat([
    Buffer.of(1, 0, 1, 2),
    publicKey.export({ type: "spki", format: "der" }).subarray(-32),
    Buffer.alloc(31),
    Buffer.of(2),
    Buffer.alloc(32, 6),
    Buffer.of(1, 1, 0, 4),
  ]);
  const rows = Array.from({ length: count }, (_, transactionIndex) => {
    const index = Buffer.alloc(4);
    index.writeUInt32LE(transactionIndex);
    const message = Buffer.concat([prefix, index]);
    const bytes = sign(null, message, privateKey);
    const identity = createRecordIdentity({
      ...scope,
      slot: scope.startSlot,
      blockHash: block.blockHash,
      transactionIndex,
      instructionPath: [0],
      transactionId: { transactionVersion: "legacy", scheme: "ed25519", bytes },
    });
    return { schemaVersion: 1 as const, identity, transactionBytes: Buffer.concat([Buffer.of(1), bytes, message]) };
  });
  block.identities = rows.map((r) => r.identity);
  block.expectedRecords = template.expectedRecords = String(count);
  const manifest = validateManifest(template);
  const bytes = encodeCoverageManifest(manifest);
  const coverage = resolveExpectedCoverage(manifest, (m) => m === manifest);
  const tree = { treeId: "restart", scope, coverage, compression: "prefix-rle" as const };
  const root = await computeMerkleRoot(rows, tree);
  const chunks: Uint8Array[] = [];
  for await (const chunk of encodeHistoricalArchive(rows, tree)) chunks.push(chunk);
  f.put("bundle/manifest.json", bytes);
  f.put("bundle/archives/part-000001.thar", Buffer.concat(chunks));
  const built = await createArchiveCatalog(await localBundleSource(f.path("bundle")), { manifestKind: "inline", partCount: 1, treeId: tree.treeId });
  f.put("bundle/catalog.json", built.bytes);
  f.put(
    "trust.json",
    json({
      ...f.trust,
      root,
      manifestSha256: digest(bytes),
      manifestDigest: built.catalog.manifestDigest,
      catalogDigest: built.catalogDigest,
      limits: { maxBatchRecords: 128 },
    }),
  );
  const first = await f.run(start + " --partitions 16 --max-batches 3");
  expect(first).toMatchObject({ code: 4, body: { importedRecords: "384", phase: "import" } });
  const pinned = resume + " --expect-head " + first.body.operationId;
  await crash(f, pinned, "after import_checkpoints");
  expect((await f.run(status)).body).toEqual({ ...first.body, command: "reconstruction-status" });
  f.sql((db) => {
    expect(db.prepare("SELECT COUNT(*) AS n FROM staged_frames").get()?.n).toBe(384);
    expect(db.prepare("SELECT COUNT(*) AS n FROM published_snapshots").get()?.n).toBe(0);
  });
  const finished = await f.run(pinned);
  expect(finished).toMatchObject({
    code: 3,
    body: {
      archiveIntegrity: "matched",
      phase: "finished",
      finding: "incomplete",
      rootHash: root.hash,
      importedRecords: String(count),
      retrievedRecords: String(count),
    },
  });
  expect((await f.run(resume)).body).toEqual(finished.body);
  f.sql((db) => {
    expect(db.prepare("SELECT count(DISTINCT ordinal) AS n FROM staged_frames").get()?.n).toBe(count);
    expect(db.prepare("SELECT root_hash,leaf_count FROM published_snapshots").all()).toEqual([{ root_hash: root.hash, leaf_count: String(count) }]);
  });
});

it("exchanges receipts between independent CLI databases and detects a third observer's conflicting evidence", async () => {
  const f = await fixture(false, "multipart");
  for (const [name, count, disagree] of [
    ["east", 1, false],
    ["west", 3, false],
    ["third", 2, true],
  ] as const) {
    const a = await rpc(),
      b = await rpc(disagree);
    const env = { FIRST: a.url, SECOND: b.url };
    const run = (cmd: string) => f.run(cmd.replace("work.db", name + ".db") + online, env);
    const result = await run(start + " --partitions " + count);
    expect(result).toMatchObject({ code: disagree ? 3 : 0, body: { finding: disagree ? "disputed" : "verified", disputedRecords: disagree ? "1" : "0" } });
    expect((await run(emit.replace("result.json", name + ".json") + " --observer " + name)).code).toBe(0);
    if (name === "west") expect(await run(check.replace("result.json", "east.json"))).toMatchObject({ code: 0, body: { status: "matched" } });
    for (const server of [a, b]) expect(server.calls).toEqual(["getGenesisHash", "getSlot", "getBlock"]);
  }
  expect(await f.run("compare --left east.json --right west.json")).toMatchObject({ code: 0, body: { status: "matched", rootsMatch: true } });
  expect(await f.run("compare --left east.json --right third.json")).toMatchObject({ code: 1, body: { status: "evidence-conflict", rootsMatch: true } });
});

it("J • leaves a paused v1 scan readable and byte-identical while a separate v2 run completes", async () => {
  const f = await fixture(true);
  const config = " --config pin.json --manifest manifest.json --state old.db";
  const first = await f.run("verify-history --archive history.thar" + config + " --max-batches 1");
  expect(first.code).toBe(4);
  const old = f.read("old.db");
  const archive = f.read("history.thar");
  expect((await f.run(resume.replace("work.db", "old.db"))).code).toBe(1);
  expect(await f.run(start)).toMatchObject({ code: 3, body: { archiveIntegrity: "matched", rootHash: f.trust.root.hash } });
  expect(f.read("old.db")).toEqual(old);
  expect(f.read("history.thar")).toEqual(archive);
  expect(await f.run("resume" + config + " --expect-head " + first.body.operationId)).toMatchObject({ code: 3, body: { totals: { validSignatures: "3" } } });
  f.sql((db) => expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(1), "old.db");
  f.sql((db) => expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(2));
});
