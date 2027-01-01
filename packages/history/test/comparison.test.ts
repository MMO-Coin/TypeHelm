import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { computeMerkleRoot, createVerificationPolicy, type MerkleRoot } from "../src/index.js";
import {
  compareReconstructionReceipts as compare,
  compareReconstructionRoots as roots,
  createReconstructionReceipt as create,
  decodeReconstructionReceipt as decode,
  encodeReconstructionReceipt as encode,
  exportReconstructionReceipt as issue,
  reconstructGlobalMerkle,
  importArchiveBundle,
  type PortableReconstructionReceipt,
} from "../src/reconstructionApi.js";
import { coordinated, signed } from "./global-merkle-fixture.js";
import { scope, error, hash } from "./coverage-fixture.js";
import { bundle, tree } from "./bundle-fixture.js";
import { memory } from "./import-fixture.js";

const golden = Buffer.from(JSON.parse(readFileSync(new URL("./fixtures/reconstruction-receipt-v1.json", import.meta.url), "utf8")).utf8);
const label = { observerRef: "observer:a", evidenceRef: "local:a" };
async function submit(options?: Parameters<typeof coordinated>[0]) {
  const f = await coordinated(options);
  return issue(f.source, f.pins, label);
}
function fields({ observerRef, evidenceRef, policy, manifestDigest, manifestRef, catalogDigest, summary }: PortableReconstructionReceipt) {
  return { observerRef, evidenceRef, policy, manifestDigest, manifestRef, catalogDigest, summary };
}
const other = "a".repeat(64);
const root: MerkleRoot = { schemaVersion: 1, algorithm: "sha256", treeId: "portable", contextHash: other, hash: "1".repeat(64), leafCount: 3n };
it("reports equal roots without claiming complete coverage", () => {
  expect(roots(root, { ...root })).toEqual({ basis: "roots", inputCount: 2, status: "matched", rootsMatch: true, coverageCountsMatch: null });
});
it.each([
  [{ hash: other }, "root-mismatch"],
  [{ leafCount: 4n }, "root-mismatch"],
  [{ treeId: "other" }, "different-scope"],
  [{ contextHash: root.hash }, "different-scope"],
] as const)("classifies a changed root %o", (change, status) => {
  const right = { ...root, ...change };
  expect(roots(root, right).status).toBe(status);
  expect(roots(right, root)).toEqual(roots(root, right));
});
it.each([
  { leafCount: -1n },
  { leafCount: 1n << 64n },
  { leafCount: 2 },
  { algorithm: "other" },
  { schemaVersion: 2 },
  { hash: "0" },
  { contextHash: null },
  { treeId: "" },
  { extra: "field" },
])("rejects malformed root %o", (change) => {
  expect(() => roots(root, { ...root, ...change } as MerkleRoot)).toThrowError(expect.objectContaining({ name: "HistoryError" }));
});
it("does not invoke a getter on untrusted root metadata", () => {
  const changed = { ...root };
  Object.defineProperty(changed, "hash", {
    get() {
      throw new Error("executed");
    },
  });
  expect(() => roots(changed, root)).toThrowError(error("INVALID_RECONSTRUCTION"));
});
it("matches independent observers across different partitions, labels and scheduling", async () => {
  const a = await submit({ count: 1, batchSize: 1 });
  const b = await coordinated({ count: 10, order: "even", batchSize: 3 });
  const receipt = await issue(b.source, b.pins, { observerRef: "observer:b", evidenceRef: "local:b" });
  expect(receipt.digest).not.toBe(a.digest);
  const result = await compare(await encode(a), receipt);
  expect(result).toEqual({ basis: "receipts", status: "matched", inputCount: 2, rootsMatch: true, coverageCountsMatch: true });
  expect(Object.isFrozen(result)).toBe(true);
});
it("ignores checkpoint lineage after several independently resumed batches", async () => {
  const f = await coordinated();
  const a = await issue(f.source, f.pins, label);
  const pins = { ...f.pins, verificationLimits: { maxBatchRecords: 3 } };
  let result = await reconstructGlobalMerkle(f.source, pins, { maxBatches: 1 });
  while (result.status === "paused")
    result = await reconstructGlobalMerkle(f.source, pins, { resume: { bytes: result.bytes, digest: result.checkpoint.digest }, maxBatches: 1 });
  const resumed = await create({ ...fields(a), summary: result });
  expect(resumed.summary.checkpoint.generation).toBe(5n);
  expect(resumed.digest).not.toBe(a.digest);
  expect((await compare(a, resumed)).status).toBe("matched");
});
it("compares raw and compressed bundles independently of transport digests", async () => {
  async function archive(codec: "none" | "prefix-rle") {
    const b = await bundle([codec, codec]);
    const { store } = memory();
    await importArchiveBundle(b.source, b.options, store);
    return issue({ archive: store, coverage: tree.coverage }, b.options, label);
  }
  const a = await archive("none"),
    b = await archive("prefix-rle");
  expect(a.catalogDigest).not.toBe(b.catalogDigest);
  expect(await compare(a, b)).toMatchObject({ rootsMatch: true, coverageCountsMatch: true, status: "incomplete" });
});
it("accepts a verified empty window", async () => {
  expect((await compare(await submit({ records: [] }), await submit({ records: [], count: 2 }))).status).toBe("matched");
});
it("preserves the unknown total of standalone archive claims", async () => {
  expect((await compare(golden, await decode(golden))).status).toBe("insufficient-data");
});
it("keeps partial coverage incomplete even with matching roots", async () => {
  const a = await submit({ ids: [1, 4, 11] });
  expect((await compare(a, a)).status).toBe("incomplete");
});
it("detects unequal counts even when the roots disagree too", async () => {
  const a = await submit(),
    b = await submit({ ids: [0, 1] });
  expect(await compare(a, b)).toMatchObject({ rootsMatch: false, coverageCountsMatch: false, status: "coverage-mismatch" });
});
it("does not infer the location of different sparse sets with equal counts", async () => {
  expect(await compare(await submit({ ids: [1, 3] }), await submit({ ids: [1, 4] }))).toMatchObject({ status: "root-mismatch", coverageCountsMatch: true });
});
it("detects a substituted record with the same identity", async () => {
  const records = signed.map((r, i) => (i === 8 ? { ...r, executionMetadataBytes: Uint8Array.of(7) } : r));
  expect((await compare(await submit(), await submit({ records }))).status).toBe("root-mismatch");
});
it.each(["requireExecutionEvidence", "requireIndependentEvidence", "requireInclusion", "requireSignature"] as const)(
  "checks the %s policy flag",
  async (key) => {
    const a = await submit();
    const b = await create({ ...fields(a), policy: { ...a.policy, [key]: !a.policy[key] } });
    expect((await compare(a, b)).status).toBe("different-policy");
  },
);
it.each([{ genesisHash: hash(4) }, { programId: hash(6) }, { endSlotExclusive: 12n }, { startSlot: 8n }, { filterVersion: 2 }])(
  "separates incompatible scopes %o",
  async (change) => {
    const a = await decode(golden);
    const local = { ...scope, ...change };
    const newRoot = await computeMerkleRoot([], { treeId: a.summary.root.treeId, scope: local });
    const summary = {
      ...a.summary,
      status: "reconstructed" as const,
      root: newRoot,
      retrievedRecords: 0n,
      checkpoint: { ...a.summary.checkpoint, contextHash: newRoot.contextHash },
    };
    const b = await create({ ...fields(a), policy: createVerificationPolicy(local), summary });
    expect(await compare(a, b)).toMatchObject({ status: "different-scope", rootsMatch: null, coverageCountsMatch: null });
  },
);
it("compares normalized manifest digests under a reused label", async () => {
  const a = await submit(),
    b = await submit({ records: signed.slice(0, 8) });
  expect((await compare(a, b)).status).toBe("different-manifest");
});
it("checks the claimed manifest reference even with the same digest", async () => {
  const a = await submit();
  expect((await compare(a, await create({ ...fields(a), manifestRef: "other" }))).status).toBe("different-manifest");
});
it("keeps a minority dispute visible in every order without counting votes", async () => {
  const f = await coordinated();
  const a = await issue(f.source, f.pins, label);
  await f.c.processPartition(0, [{ ...signed[0]!, executionMetadataBytes: Uint8Array.of(6) }]);
  const progress = await f.c.commitReconstructionProgress();
  const disputed = await issue({ ...f.source, progressDigest: progress.digest }, f.pins, label);
  for (const inputs of [
    [a, a, disputed],
    [a, disputed, a],
    [disputed, a, a],
    [disputed, disputed],
  ]) {
    expect(await compare(inputs)).toMatchObject({ status: "evidence-conflict", rootsMatch: true });
  }
});
it("validates a late invalid input even after an earlier disagreement", async () => {
  const a = await submit();
  await expect(compare([a, await submit({ ids: [1] }), { ...a, digest: other }])).rejects.toThrowError(error("ARCHIVE_INTEGRITY_MISMATCH"));
});
it("rejects tampered completion before comparison", async () => {
  const a = await submit({ ids: [1] });
  const bad = { ...a, summary: { ...a.summary, status: "verified" } };
  await expect(compare(a, bad as PortableReconstructionReceipt)).rejects.toThrowError(error("INVALID_RECONSTRUCTION"));
});
it("snapshots input bytes before awaiting hashes", async () => {
  const input = Buffer.from(golden);
  const result = compare(input, golden);
  input.fill(0);
  expect((await result).rootsMatch).toBe(true);
});
it("needs at least two submissions and never assigns an identity threshold", async () => {
  expect((await compare([])).status).toBe("insufficient-data");
  expect((await compare([golden])).status).toBe("insufficient-data");
  expect(await compare([golden, golden])).not.toHaveProperty("quorum");
});
it("caps group size, per-receipt bytes and total in-flight input", async () => {
  await expect(compare(Array(65).fill(golden))).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  await expect(compare(golden, golden, { limits: { maxReceiptBytes: golden.length - 1 } })).rejects.toThrowError(error("LIMIT_EXCEEDED"));
  await expect(compare(Array(64).fill(new Uint8Array(150000)))).rejects.toThrowError(error("LIMIT_EXCEEDED"));
});
