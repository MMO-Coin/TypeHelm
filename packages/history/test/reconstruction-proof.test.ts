import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { computeMerkleRoot, createMerkleProof, verifyMerkleProof, encodeHistoricalArchive, createVerificationPolicy } from "../src/index.js";
import { createReconstructionProof as proof, importHistoricalArchive, reconstructGlobalMerkle as rebuild } from "../src/reconstructionApi.js";
import { coordinated, signed } from "./global-merkle-fixture.js";
import { error } from "./coverage-fixture.js";
import { memory } from "./import-fixture.js";

it.each([0, 1, 2, 4, 6, 7, 8, 11, 12])("returns the P0 sibling path for global leaf %i across partitions", async (i) => {
  const f = await coordinated({ count: 10 });
  const result = await proof(f.source, f.pins, BigInt(i));
  expect(result).toEqual(await createMerkleProof(signed, BigInt(i), f.tree));
  expect(await verifyMerkleProof(f.frames[i]!, result, f.pins.expectedRoot, f.tree)).toBe(true);
  expect(await verifyMerkleProof(f.frames[(i + 1) % 13]!, result, f.pins.expectedRoot, f.tree)).toBe(false);
  expect(Object.isFrozen(result.siblings)).toBe(true);
});
it.each([0, 1, 2, 3, 4])("proves sparse global leaf %i using the original absolute position", async (i) => {
  const ids = [1, 3, 6, 8, 11];
  const f = await coordinated({ ids });
  const result = await proof(f.source, f.pins, BigInt(i));
  expect(result).toEqual(await createMerkleProof(f.selected, BigInt(i), f.tree));
  expect(await verifyMerkleProof(f.frames[ids[i]!]!, result, f.pins.expectedRoot, f.tree)).toBe(true);
  expect(await verifyMerkleProof(f.frames[ids[i]!]!, { ...result, leafIndex: BigInt(ids[i]!) }, f.pins.expectedRoot, f.tree)).toBe(false);
});
it.each([-1n, 13n, 1n << 64n])("rejects out-of-tree proof index %s before reading frames", async (i) => {
  const f = await coordinated();
  await expect(proof(f.source, f.pins, i)).rejects.toThrowError(error("INVALID_RECORD"));
  expect(f.reads).toEqual([]);
});
it("never returns a path when a later leaf fails verification", async () => {
  const f = await coordinated();
  f.frames[12] = f.frames[0]!;
  await expect(proof(f.source, f.pins, 0n)).rejects.toThrowError(error("CONFLICTING_EVIDENCE"));
});
it("compares the full pinned root before returning a proof", async () => {
  const f = await coordinated();
  await expect(proof(f.source, { ...f.pins, expectedRoot: { ...f.pins.expectedRoot, hash: "f".repeat(64) } }, 0n)).rejects.toThrowError(
    error("ARCHIVE_INTEGRITY_MISMATCH"),
  );
});
it("matches the unchanged golden THMR v1 root for the first original THRC frame", async () => {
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
  const opts = { treeId: "golden", scope };
  const root = await computeMerkleRoot([bytes], opts);
  expect(root.hash).toBe("56ec8d1ac7c906c91997f8fb2b35c9fb1c892ba66dfe309489e500234e2cd2ef");
  const pins = { schemaVersion: 1 as const, policy: createVerificationPolicy(scope), manifestDigest: null, catalogDigest: null, expectedRoot: root };
  const { store } = memory();
  await importHistoricalArchive({ seekable: false, openPart: () => encodeHistoricalArchive([bytes], opts) }, root, opts, store);
  expect(await rebuild({ archive: store }, pins)).toMatchObject({ status: "reconstructed", root, expectedRecords: null });
  const p = await proof({ archive: store }, pins, 0n);
  expect(p.siblings).toEqual([]);
  expect(await verifyMerkleProof(bytes, p, root, opts)).toBe(true);
});
