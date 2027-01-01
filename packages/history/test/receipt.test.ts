import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { computeMerkleRoot, createVerificationPolicy, encodeHistoricalArchive } from "../src/index.js";
import {
  createReconstructionReceipt as create,
  decodeReconstructionReceipt as decode,
  encodeReconstructionReceipt as encode,
  exportReconstructionReceipt as issue,
  importHistoricalArchive,
  reconstructGlobalMerkle,
  type PortableReconstructionReceipt,
} from "../src/reconstructionApi.js";
import { error } from "./coverage-fixture.js";
import { coordinated } from "./global-merkle-fixture.js";
import { memory } from "./import-fixture.js";

const golden = JSON.parse(readFileSync(new URL("./fixtures/reconstruction-receipt-v1.json", import.meta.url), "utf8"));
const wire = Buffer.from(golden.utf8);
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const label = { observerRef: "observer:golden", evidenceRef: "archive:golden" };
const invalid = error("INVALID_RECONSTRUCTION");
const mismatch = error("ARCHIVE_INTEGRITY_MISMATCH");
function claim({ observerRef, evidenceRef, manifestRef, manifestDigest, catalogDigest, policy, summary }: PortableReconstructionReceipt) {
  return { observerRef, evidenceRef, manifestRef, manifestDigest, catalogDigest, policy, summary };
}

it("reproduces the exact v1 bytes from the original golden THRC frame", async () => {
  const bytes = Buffer.from(JSON.parse(readFileSync(new URL("./fixtures/canonical-record-v1.json", import.meta.url), "utf8"))[0].hex, "hex");
  const scope = {
    genesisHash: "1".repeat(32),
    programId: "1".repeat(31) + "2",
    commitment: "finalized" as const,
    startSlot: 0n,
    endSlotExclusive: 1n << 64n,
    filterVersion: 1,
    orderingVersion: 1,
  };
  const tree = { treeId: "golden", scope };
  const root = await computeMerkleRoot([bytes], tree);
  const { store } = memory();
  await importHistoricalArchive({ seekable: false, openPart: () => encodeHistoricalArchive([bytes], tree) }, root, tree, store);
  const pins = { schemaVersion: 1 as const, policy: createVerificationPolicy(scope), expectedRoot: root, catalogDigest: null, manifestDigest: null };
  const receipt = await issue({ archive: store }, pins, label);
  expect(Buffer.from(await encode(receipt))).toEqual(wire);
  expect(sha(wire)).toBe(golden.sha256);
  expect(await decode(wire)).toEqual(receipt);
  expect(receipt.summary).toMatchObject({ status: "reconstructed", expectedRecords: null, readyRecords: 0n, remainingRecords: null });
});

it("uses independent domains for the historical fields and the envelope", () => {
  const { digest, ...body } = JSON.parse(golden.utf8);
  const { policy, manifestRef, manifestDigest, summary: s } = body;
  expect(sha(JSON.stringify(["THRR/receipt/1", body]))).toBe(digest);
  expect(
    sha(
      JSON.stringify([
        "THRR/commitment/1",
        policy,
        manifestRef,
        manifestDigest,
        s.status,
        s.root,
        s.expectedRecords,
        s.retrievedRecords,
        s.readyRecords,
        s.missingRecords,
        s.remainingRecords,
        s.disputedRecords,
      ]),
    ),
  ).toBe(body.commitmentDigest);
});
it("normalizes property order and freezes every portable object", async () => {
  const receipt = await decode(wire);
  const input = Object.fromEntries(Object.entries(claim(receipt)).reverse());
  const copy = await create(input as ReturnType<typeof claim>);
  expect(Buffer.from(await encode(copy))).toEqual(wire);
  for (const item of [copy, copy.summary, copy.summary.root, copy.summary.checkpoint, copy.policy, copy.policy.scope]) expect(Object.isFrozen(item)).toBe(true);
});
it("projects a completed replay without its local frontier or storage bytes", async () => {
  const { source, pins } = await coordinated();
  const summary = await reconstructGlobalMerkle(source, pins);
  const result = await create({ ...label, policy: pins.policy, manifestDigest: pins.manifestDigest, manifestRef: "fixture", catalogDigest: null, summary });
  expect(result).toEqual(await issue(source, pins, label));
  expect(result.summary).not.toHaveProperty("bytes");
  expect(result.summary.checkpoint).not.toHaveProperty("snapshot");
  expect(await decode(await encode(result))).toEqual(result);
});
it("refuses a paused checkpoint even with a valid saved frontier", async () => {
  const { source, pins } = await coordinated();
  const summary = await reconstructGlobalMerkle(source, { ...pins, verificationLimits: { maxBatchRecords: 2 } }, { maxBatches: 1 });
  await expect(
    create({ ...label, policy: pins.policy, manifestDigest: pins.manifestDigest, manifestRef: "fixture", catalogDigest: null, summary }),
  ).rejects.toThrowError(invalid);
});
it("does not execute accessors on an in-memory claim", async () => {
  const input = claim(await decode(wire));
  Object.defineProperty(input, "observerRef", {
    get() {
      throw new Error("unexpected getter");
    },
  });
  await expect(create(input)).rejects.toThrowError(invalid);
});
it("snapshots exactly the submitted view before the first await", async () => {
  const data = Buffer.concat([Buffer.of(0), wire, Buffer.of(0)]);
  const result = decode(data.subarray(1, -1));
  data.fill(0);
  expect(await result).toEqual(await decode(wire));
});
it("enforces the inclusive byte limit on input, creation and encoding", async () => {
  const options = { limits: { maxReceiptBytes: wire.length } };
  const receipt = await decode(wire, options);
  expect(await encode(receipt, options)).toHaveLength(wire.length);
  options.limits.maxReceiptBytes--;
  for (const run of [() => decode(Buffer.alloc(wire.length), options), () => encode(receipt, options), () => create(claim(receipt), options)])
    await expect(run()).rejects.toThrowError(error("LIMIT_EXCEEDED"));
});
it("rejects a changed claim on encode instead of silently renewing its checksum", async () => {
  await expect(encode({ ...(await decode(wire)), observerRef: "another" })).rejects.toThrowError(mismatch);
});

it.each([
  ["version", "schemaVersion", 2, "UNSUPPORTED_SCHEMA"],
  ["summary version", "summary.schemaVersion", 0, "UNSUPPORTED_SCHEMA"],
  ["tree version", "summary.root.schemaVersion", 2, "UNSUPPORTED_SCHEMA"],
  ["algorithm", "summary.root.algorithm", "sha512", "UNSUPPORTED_SCHEMA"],
  ["checkpoint version", "summary.checkpoint.schemaVersion", 2, "UNSUPPORTED_SCHEMA"],
  ["blank label", "observerRef", ""],
  ["oversized label", "observerRef", "a".repeat(257)],
  ["evidence label", "evidenceRef", "has spaces"],
  ["manifest without digest", "manifestRef", "missing"],
  ["digest without manifest", "manifestDigest", "a".repeat(64)],
  ["catalog without manifest", "catalogDigest", "a".repeat(64)],
  ["policy", "policy.requireInclusion", "false", "INVALID_POLICY"],
  ["ordering", "policy.scope.orderingVersion", 2, "UNSUPPORTED_SCHEMA"],
  ["finality", "policy.scope.commitment", "confirmed", "INVALID_POLICY"],
  ["wrong context", "summary.root.treeId", "changed", "ARCHIVE_INTEGRITY_MISMATCH"],
  ["leaf count", "summary.root.leafCount", "2"],
  ["numeric count", "summary.retrievedRecords", 1],
  ["negative count", "summary.readyRecords", "-1"],
  ["noncanonical count", "summary.disputedRecords", "00"],
  ["integer overflow", "summary.retrievedRecords", "18446744073709551616"],
  ["unjustified completion", "summary.status", "verified"],
  ["unknown remaining", "summary.remainingRecords", "0"],
  ["unknown missing", "summary.missingRecords", "1"],
  ["unsupported state", "summary.status", "failed"],
  ["generation", "summary.checkpoint.generation", "0"],
  ["previous head", "summary.checkpoint.previousDigest", "a".repeat(64)],
  ["checkpoint binding", "summary.checkpoint.contextHash", "a".repeat(64)],
  ["checkpoint operation", "summary.checkpoint.operationId", "A".repeat(64)],
  ["unknown field", "summary.timestamp", 123],
  ["label tampering", "observerRef", "observer:changed", "ARCHIVE_INTEGRITY_MISMATCH"],
  ["checkpoint tampering", "summary.checkpoint.digest", "a".repeat(64), "ARCHIVE_INTEGRITY_MISMATCH"],
  ["commitment", "commitmentDigest", "a".repeat(64), "ARCHIVE_INTEGRITY_MISMATCH"],
  ["checksum", "digest", "a".repeat(64), "ARCHIVE_INTEGRITY_MISMATCH"],
] as const)("rejects %s", async (_name, path, value, code?: string) => {
  const body = JSON.parse(golden.utf8);
  const keys = path.split(".");
  const key = keys.pop()!;
  const parent = keys.reduce((obj, k) => obj[k], body);
  parent[key] = value;
  await expect(decode(Buffer.from(JSON.stringify(body)))).rejects.toThrowError(error(code ?? "INVALID_RECONSTRUCTION"));
});
it.each([
  ["whitespace", " " + golden.utf8],
  ["duplicate keys", '{"schemaVersion":1,' + golden.utf8.slice(1)],
  ["reordered fields", JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(golden.utf8)).reverse()))],
  ["truncation", golden.utf8.slice(0, -1)],
  ["non-ASCII", golden.utf8 + "\u00a0"],
  ["missing evidence", golden.utf8.replace('"evidenceRef":"archive:golden",', "")],
])("rejects noncanonical bytes with %s", async (_, input) => {
  await expect(decode(Buffer.from(input))).rejects.toThrowError(invalid);
});
