import { existsSync, unlinkSync } from "node:fs";
import { expect, it } from "vitest";
import { json } from "../src/config.js";
import { fixture, start, resume, status, other, rpc, online, emit, check } from "./reconstruction-fixture.js";
const manifest = "verify-manifest --manifest manifest.json --config pin.json";
const bundle = "verify-bundle --bundle bundle --config trust.json";

it("checks the exact manifest pin with the existing observer configuration", async () => {
  const f = await fixture();
  expect(await f.run(manifest)).toMatchObject({
    code: 0,
    body: { schemaVersion: 1, command: "verify-manifest", status: "verified", manifestDigest: f.trust.manifestDigest, expectedRecords: "3" },
  });
  f.put("manifest.json", Buffer.concat([f.read("manifest.json"), Buffer.of(32)]));
  expect(await f.run(manifest)).toMatchObject({ code: 1, body: { code: "ARCHIVE_INTEGRITY_MISMATCH" } });
});
it.each([false, true])("verifies a local bundle and its manifest without creating state, paged=%s", async (paged) => {
  const f = await fixture(paged);
  expect(await f.run(bundle.replace("verify-bundle", "verify-manifest"))).toMatchObject({
    code: 0,
    body: { status: "verified", expectedRecords: "3", manifestDigest: f.trust.manifestDigest },
  });
  expect(await f.run(bundle)).toMatchObject({
    code: 0,
    body: { command: "verify-bundle", archiveIntegrity: "matched", status: "verified", partCount: 1, leafCount: "3", rootHash: f.trust.root.hash },
  });
  expect(existsSync(f.path("work.db"))).toBe(false);
});
it.each([false, true])("reconstructs offline, retaining blocked findings, paged=%s", async (paged) => {
  const f = await fixture(paged);
  const result = await f.run(start + " --partitions 2");
  expect(result).toMatchObject({
    code: 3,
    body: {
      phase: "finished",
      status: "blocked",
      finding: "incomplete",
      archiveIntegrity: "matched",
      expectedRecords: "3",
      retrievedRecords: "3",
      readyRecords: "0",
      missingRecords: "0",
      remainingRecords: "3",
      partitionCount: 2,
      partitions: [
        { partitionId: 0, retrievedRecords: "2" },
        { partitionId: 1, retrievedRecords: "1" },
      ],
    },
  });
  expect(result.stdout.trim().split("\n")).toHaveLength(1);
  expect((await f.run(status)).body).toEqual({ ...result.body, command: "reconstruction-status" });
  expect((await f.run(resume)).body).toEqual({ ...result.body, command: "resume-reconstruction" });
});
it("performs finalized read-only verification, then verifies a receipt without further requests", async () => {
  const f = await fixture(),
    a = await rpc(),
    b = await rpc();
  const env = { FIRST: a.url, SECOND: b.url };
  const result = await f.run(start + online + " --partitions 3", env);
  expect(result).toMatchObject({ code: 0, body: { status: "verified", finding: "verified", readyRecords: "3", remainingRecords: "0" } });
  expect((await f.run(emit + online, env)).code).toBe(0);
  expect(await f.run(check + online, env)).toMatchObject({ code: 0, body: { status: "matched", finding: "verified" } });
  for (const server of [a, b]) expect(server.calls).toEqual(["getGenesisHash", "getSlot", "getBlock"]);
  for (const text of [result.stdout, result.stderr, f.read("result.json").toString(), f.read("work.db").toString()])
    expect(text).not.toMatch(/secret-endpoint|private-value|127\.0\.0\.1/);
});
it("keeps one conflicting execution visible", async () => {
  const f = await fixture(),
    a = await rpc(),
    b = await rpc(true);
  expect(await f.run(start + online, { FIRST: a.url, SECOND: b.url })).toMatchObject({
    code: 3,
    body: { status: "blocked", finding: "disputed", disputedRecords: "1", readyRecords: "2" },
  });
});
it("leaves network access disabled without flags even if environment settings exist", async () => {
  const f = await fixture(),
    a = await rpc();
  expect((await f.run(start, { FIRST: a.url })).code).toBe(3);
  expect(a.calls).toEqual([]);
});
it("binds provider settings and redacts changed endpoint secrets on failure", async () => {
  const f = await fixture(),
    a = await rpc(),
    b = await rpc();
  const env = { FIRST: a.url, SECOND: b.url };
  expect((await f.run(start + online + " --max-batches 1", env)).code).toBe(4);
  const result = await f.run(resume + online, { ...env, SECOND: b.url + "changed" });
  expect(result).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  expect(result.stderr).not.toMatch(/secret-endpoint|private-value|127\.0\.0\.1/);
  expect(a.calls).toEqual([]);
});
it("does not allow the same origin to supply independent groups", async () => {
  const f = await fixture(),
    a = await rpc();
  expect((await f.run(start + online, { FIRST: a.url, SECOND: a.url })).code).toBe(2);
  expect(a.calls).toEqual([]);
});
it.each(["bundle/catalog.json", "bundle/manifest.json", "bundle/archives/part-000001.thar"])("fails closed on missing %s", async (name) => {
  const f = await fixture();
  unlinkSync(f.path(name));
  expect((await f.run(bundle)).code).toBe(1);
  expect((await f.run(start)).code).toBe(1);
});
it.each(["catalogDigest", "manifestDigest", "manifestSha256", "hash", "contextHash", "leafCount"])("rejects changed trust field %s", async (key) => {
  const f = await fixture();
  if (["hash", "contextHash", "leafCount"].includes(key)) f.trust.root[key] = key === "leafCount" ? "4" : other;
  else f.trust[key] = other;
  f.put("trust.json", json(f.trust));
  expect((await f.run(bundle)).code).toBe(1);
  expect((await f.run(start)).code).toBe(1);
  expect(existsSync(f.path("work.db"))).toBe(false);
});
it.each([
  "--partitions 0",
  "--partitions 10001",
  "--partitions 1.5",
  "--max-batches 0",
  "--min-sources 2",
  "--rpc wallet",
  "--state second",
  "--expect-head bad",
  "--wallet secret",
])("rejects invalid reconstruction flags %s", async (flag) => {
  const f = await fixture();
  const result = await f.run(start + " " + flag);
  expect(result.code).toBe(2);
  expect(result.stderr).not.toContain("secret");
  expect(existsSync(f.path("work.db"))).toBe(false);
});
it("rejects untrusted network instructions in a bundle without fetching", async () => {
  const f = await fixture(),
    a = await rpc();
  f.put("bundle/catalog.json", json({ url: a.url }));
  const result = await f.run(start);
  expect(result.code).toBe(1);
  expect(result.stderr).not.toContain("secret-endpoint");
  expect(a.calls).toEqual([]);
});
it("rejects duplicate configuration keys", async () => {
  const f = await fixture();
  f.put("trust.json", '{"schemaVersion":1,' + json(f.trust).slice(1));
  expect(await f.run(bundle)).toMatchObject({ code: 2, body: { code: "INVALID_JSON" } });
});
it("does not echo a secret mistakenly supplied as a resource setting", async () => {
  const f = await fixture();
  f.put("trust.json", json({ ...f.trust, limits: { "https://invalid.test/private-value": 1 } }));
  const result = await f.run(start);
  expect(result.body.code).toBe("INVALID_LIMIT");
  expect(result.stderr).not.toContain("private-value");
});

it("does not turn unresolved ranges into verified empty coverage", async () => {
  const f = await fixture(false, "unknown");
  expect(await f.run(start)).toMatchObject({
    code: 3,
    body: { finding: "reconstructed", retrievedRecords: "3", expectedRecords: null, remainingRecords: null, missingRecords: "0" },
  });
  expect((await f.run(emit)).code).toBe(0);
  expect((await f.run(check)).code).toBe(3);
});
it("verifies a pinned empty history without making requests", async () => {
  const f = await fixture(false, "empty");
  expect(await f.run(start)).toMatchObject({ code: 0, body: { status: "verified", readyRecords: "0", expectedRecords: "0", partitions: [] } });
});
it("aligns non-contiguous archive ordinals to the correct global partitions", async () => {
  const f = await fixture(false, "sparse");
  expect(await f.run(start + " --partitions 3")).toMatchObject({
    code: 3,
    body: { retrievedRecords: "2", missingRecords: "1", partitions: [{ partitionId: 0 }, { partitionId: 2 }] },
  });
});
it("resumes across archive parts with different codecs", async () => {
  const f = await fixture(false, "multipart");
  expect(await f.run(bundle)).toMatchObject({ code: 0, body: { partCount: 2 } });
  expect(await f.run(start + " --max-batches 1")).toMatchObject({ code: 4, body: { importedRecords: "1" } });
  expect(await f.run(resume)).toMatchObject({ code: 3, body: { retrievedRecords: "3", archiveIntegrity: "matched" } });
});
