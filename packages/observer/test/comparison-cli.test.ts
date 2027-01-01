import { existsSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { createReconstructionReceipt, decodeReconstructionReceipt, encodeReconstructionReceipt } from "@typehelm/history/reconstruction";
import { fixture, start, status, emit, check, online, rpc, other } from "./reconstruction-fixture.js";

const compare = "compare --left result.json --right peer.json";
it("exports deterministic compact bytes and replays an offline receipt without claiming completion", async () => {
  const f = await fixture();
  const run = await f.run(start);
  const exported = await f.run(emit + " --observer west");
  expect(exported).toMatchObject({ code: 0, body: { status: "exported", finding: "incomplete", commitmentDigest: run.body.commitmentDigest } });
  const receipt = await decodeReconstructionReceipt(f.read("result.json"));
  expect(receipt.observerRef).toBe("west");
  expect(receipt.digest).toBe(exported.body.receiptDigest);
  expect((await f.run(emit.replace("result.json", "peer.json") + " --observer west")).body).toEqual(exported.body);
  expect(f.read("peer.json")).toEqual(f.read("result.json"));
  expect(await f.run(check)).toMatchObject({ code: 3, body: { status: "matched", finding: "incomplete", readyRecords: "0" } });
  expect(await f.run(compare)).toMatchObject({
    code: 3,
    body: { status: "incomplete", basis: "receipts", rootsMatch: true, localization: "insufficient-data" },
  });
  expect((await f.run(status)).body.operationId).toBe(run.body.operationId);
});
it("matches independent online observers with different layouts and providers", async () => {
  const f = await fixture(),
    a = await rpc(),
    b = await rpc(),
    c = await rpc(),
    d = await rpc();
  const west = { FIRST: a.url, SECOND: b.url },
    east = { FIRST: c.url, SECOND: d.url };
  expect((await f.run(start + online, west)).code).toBe(0);
  expect((await f.run(emit + online + " --observer west", west)).code).toBe(0);
  expect((await f.run(start.replace("work.db", "peer.db") + online + " --partitions 3", east)).code).toBe(0);
  expect((await f.run(emit.replace("work.db", "peer.db").replace("result.json", "peer.json") + online + " --observer east", east)).code).toBe(0);
  expect(await f.run(check.replace("work.db", "peer.db") + online, east)).toMatchObject({ code: 0, body: { status: "matched", finding: "verified" } });
  expect(await f.run(compare)).toMatchObject({ code: 0, body: { status: "matched", inputCount: 2, rootsMatch: true, coverageCountsMatch: true } });
  expect(f.read("result.json")).not.toEqual(f.read("peer.json"));
});
it("keeps an execution dispute visible even when both roots match", async () => {
  const f = await fixture(),
    a = await rpc(),
    b = await rpc(true);
  const env = { FIRST: a.url, SECOND: b.url };
  await f.run(start);
  await f.run(emit);
  await f.run(start.replace("work.db", "peer.db") + online, env);
  await f.run(emit.replace("work.db", "peer.db").replace("result.json", "peer.json") + online, env);
  expect(await f.run(compare)).toMatchObject({ code: 1, body: { status: "evidence-conflict", rootsMatch: true } });
});
it("does not accept a rehashed false completion as local verification", async () => {
  const f = await fixture();
  await f.run(start);
  await f.run(emit);
  const { observerRef, evidenceRef, policy, manifestDigest, manifestRef, catalogDigest, summary } = await decodeReconstructionReceipt(f.read("result.json"));
  const forged = await createReconstructionReceipt({
    observerRef,
    evidenceRef,
    policy,
    manifestDigest,
    manifestRef,
    catalogDigest,
    summary: { ...summary, status: "verified", expectedRecords: 3n, readyRecords: 3n, missingRecords: 0n, remainingRecords: 0n, disputedRecords: 0n },
  });
  f.put("result.json", await encodeReconstructionReceipt(forged));
  expect(await f.run(check)).toMatchObject({ code: 1, body: { code: "CONFLICTING_EVIDENCE" } });
});
it("does not expose untrusted labels or replace an existing receipt", async () => {
  const f = await fixture();
  await f.run(start);
  f.put("result.json", "protected");
  expect(await f.run(emit)).toMatchObject({ code: 2, body: { code: "OUTPUT_EXISTS" } });
  expect(f.read("result.json").toString()).toBe("protected");
  expect(readdirSync(f.path(".")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  const result = await f.run(emit + " --observer https://example.test/private-value");
  expect(result.code).toBe(2);
  expect(result.stderr).not.toContain("private-value");
});
it("refuses receipt operations while import or verification is paused", async () => {
  const f = await fixture();
  await f.run(start + " --max-batches 3");
  expect((await f.run(emit)).code).toBe(2);
  expect((await f.run(check)).code).toBe(2);
  expect(existsSync(f.path("result.json"))).toBe(false);
});
it("checks the local head pin before publishing any output", async () => {
  const f = await fixture();
  await f.run(start);
  expect(await f.run(emit + " --expect-head " + other)).toMatchObject({ code: 1, body: { code: "STALE_CHECKPOINT" } });
  expect(existsSync(f.path("result.json"))).toBe(false);
});
it("rejects damaged bytes on verification and comparison", async () => {
  const f = await fixture();
  await f.run(start);
  await f.run(emit);
  const bytes = f.read("result.json");
  f.put("peer.json", bytes);
  f.put("result.json", bytes.toString().replace('"local"', '"forged"'));
  for (const command of [check, compare]) expect(await f.run(command)).toMatchObject({ code: 1, body: { code: "ARCHIVE_INTEGRITY_MISMATCH" } });
});
it.each([
  "compare --left a",
  "compare --right a",
  compare + " --rpc one=FIRST",
  compare + " --left other",
  "verify-receipt --receipt result.json",
  "export-receipt --state work.db",
])("rejects incomplete or unexpected flags %s", async (command) => {
  const f = await fixture();
  expect((await f.run(command)).code).toBe(2);
});
