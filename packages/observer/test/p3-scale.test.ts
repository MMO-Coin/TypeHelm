import { createCatalogDirectory, writeManifestDirectory } from "@typehelm/history/reconstruction";
import { validateManifest } from "@typehelm/history";
import { localBundleSource } from "../src/bundle.js";
import { expect, it } from "vitest";
import { fixture, start, emit, common, status, online, rpc } from "./reconstruction-fixture.js";
import { readdirSync, truncateSync } from "node:fs";
it("reports estimates separately and rejects invalid budgets and layouts", async () => {
  const f = await fixture();
  expect((await f.run("preflight --records 1000000 --profile 128")).body).toMatchObject({ status: "estimate", required: "540000000", profileMiB: 128 });
  for (const args of [
    "preflight --records 0",
    "preflight --records 5 --profile 512 --profile 256",
    "coverage-inspect --storage v4 --state work.db",
    start + " --prefetch 9999",
  ])
    expect((await f.run(args)).code).toBe(2);
}, 30000);
it("counts v3 stored bytes, audits without advancing the cursor and leaves offline evidence blocked", async () => {
  const f = await fixture();
  const mode = " --storage v3";
  const run = await f.run(start + mode + " --prefetch 2");
  expect(run.code, JSON.stringify(run)).toBe(3);
  const before = await f.run(status + mode);
  const summary = await f.run("coverage-inspect --state work.db");
  expect(summary.body).toMatchObject({ representation: "paged", durableOrdinal: before.body.leafCount, unknown: false });
  const stored = await f.run("storage-inspect --state work.db");
  expect(stored.body.orphanFiles).toBe(0);
  expect(Number(stored.body.chunkBytes)).toBeGreaterThan(0);
  expect((await f.run(emit + mode)).code).toBe(0);
  const opts = common + mode + " --receipt result.json";
  expect((await f.run("audit" + opts)).body).toMatchObject({ integrity: "matched", evidenceComplete: false });
  expect((await f.run("qualify" + opts + " --records " + before.body.leafCount)).body.qualification).toBe("blocked");
  expect((await f.run("qualify" + opts + " --records 9999")).code).toBe(2);
  expect((await f.run(status + mode)).body).toEqual(before.body);
  const first = readdirSync(f.path("work.db.chunks"))[0]!;
  truncateSync(f.path("work.db.chunks/" + first), 1);
  expect((await f.run("storage-inspect --state work.db")).code).not.toBe(0);
  expect((await f.run("audit" + opts)).code).toBe(1);
}, 40000);
it.each([false, true])(
  "replays paged v3 evidence with independent providers, disagreement=%s",
  async (conflict) => {
    const f = await fixture(true),
      a = await rpc(),
      b = await rpc(conflict),
      env = { FIRST: a.url, SECOND: b.url };
    const mode = " --storage v3" + online;
    const result = await f.run(start + mode, env);
    expect(result.code, JSON.stringify(result)).toBe(conflict ? 3 : 0);
    expect((await f.run(emit + mode, env)).code).toBe(0);
    const qualified = await f.run("qualify" + common + mode + " --receipt result.json --records " + result.body.leafCount, env);
    expect(qualified.body.qualification, JSON.stringify(qualified)).toBe(conflict ? "blocked" : "verified-dataset");
  },
  40000,
);
it("reopens directory catalogs and catches changed manifest pages", async () => {
  const f = await fixture(true);
  const manifest = validateManifest(JSON.parse(f.read("manifest.json").toString()));
  const write = (id: string, bytes: Uint8Array) => f.put("bundle/indexes/" + id + ".json", bytes);
  const index = await writeManifestDirectory(manifest, write, { pageSize: 1, fanout: 2 });
  f.put("bundle/indexes/index.json", index.index);
  const catalog = await createCatalogDirectory(
    await localBundleSource(f.path("bundle")),
    { treeId: f.trust.root.treeId, partCount: 1, manifestKind: "paged", pageSize: 1, fanout: 2 },
    write,
  );
  f.put("bundle/catalog.json", catalog.bytes);
  f.put("trust.json", JSON.stringify({ ...f.trust, manifestSha256: index.indexSha256, catalogDigest: catalog.catalogDigest }));
  const options = " --catalog directory --storage v3";
  expect((await f.run(start + options)).code).toBe(3);
  expect((await f.run(emit + options)).code).toBe(0);
  const replay = "audit" + common + options + " --receipt result.json";
  expect((await f.run(replay)).body.integrity).toBe("matched");
  f.put("bundle/indexes/index.json", "{}");
  expect((await f.run(replay)).code).not.toBe(0);
}, 40000);
