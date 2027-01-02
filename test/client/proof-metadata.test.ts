import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compactProof, reconstructCompleteProof } from "../../src/proofs/compact.js";
import { decodeCompactProof, decodeCompleteProof, encodeCompactProof, encodeCompleteProof } from "../../src/proofs/encoding.js";
import { ProofError } from "../../src/proofs/errors.js";
import { computeProofRoot, hashBinaryMetadata, hashBinaryProofLeaf, hashF1Leaf } from "../../src/proofs/hashing.js";
import { decodeBinaryMetadata, encodeBinaryMetadata } from "../../src/proofs/metadata.js";
import type { BinaryLeafScope, BinaryMetadata } from "../../src/proofs/types.js";
import { rootFor, standard } from "../proof-f1.js";
import { compactStandard, context, key, selectors } from "../proof-f2.js";

const fixture: { legacyLeaf: string; vectors: { payloadHex: string; metadata: string; metadataHash: string; leaf: string; root: string }[] } = JSON.parse(
  readFileSync(new URL("../fixtures/transactions/proof-metadata.json", import.meta.url), "utf8"),
);
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const observation: BinaryMetadata = {
  version: 1,
  sourceId: 0x0807060504030201n,
  observationSequence: 0x9080706050403020n,
  observedSlot: 0xfedcba9876543210n,
  payload: new Uint8Array(),
};
const authority = key(1);
const scope: BinaryLeafScope = { ...selectors, programAddress: key(100), treeId: Buffer.alloc(32, 7), treeVersion: 1 };
const legacy = decodeCompleteProof(standard);
const binary = { ...legacy, metadata: encodeBinaryMetadata(observation) };
const profile = "binary-v1";

describe("canonical binary observation metadata", () => {
  it.each(fixture.vectors)("matches the independent Keccak vector for payload '$payloadHex' through both transports", (vector) => {
    const fields = { ...observation, payload: Uint8Array.from(Buffer.from(vector.payloadHex, "hex")) };
    const metadata = encodeBinaryMetadata(fields);
    expect(hex(metadata)).toBe(vector.metadata);
    expect(decodeBinaryMetadata(metadata)).toEqual(fields);
    expect(hex(hashBinaryMetadata(metadata))).toBe(vector.metadataHash);

    const base = context();
    const root = Buffer.from(vector.root, "hex");
    const ctx = { ...base, expected: { ...base.expected, root }, records: [{ ...base.records[0], root }] };
    const bytes = encodeCompleteProof({ ...legacy, metadata }, profile);
    const full = decodeCompleteProof(bytes, profile);
    const compact = compactProof(full, ctx, profile);
    const wire = encodeCompactProof(compact, profile);
    expect(bytes.length).toBe(840 + metadata.length);
    expect(wire.length).toBe(764 + metadata.length);
    expect(wire.subarray(20)).toEqual(bytes.subarray(96));
    const restored = reconstructCompleteProof(decodeCompactProof(wire, profile), ctx, profile);
    expect(encodeCompleteProof(restored, profile)).toEqual(bytes);
    for (const proof of [full, restored]) {
      const leaf = hashBinaryProofLeaf(authority, proof, scope);
      expect(hex(leaf)).toBe(vector.leaf);
      expect(hex(computeProofRoot(leaf, proof.siblings))).toBe(vector.root);
    }
    expect(() => decodeCompleteProof(bytes)).toThrow(ProofError);
    expect(() => decodeCompactProof(wire)).toThrow(ProofError);
    expect(() => compactProof(full, ctx)).toThrow(ProofError);
    expect(() => reconstructCompleteProof(compact, ctx)).toThrow(ProofError);
    expect(() => reconstructCompleteProof({ ...compact, policyVersion: 0 }, ctx, profile)).toThrowError(expect.objectContaining({ code: "CONTEXT_MISMATCH" }));
  });

  it("keeps the legacy UTF-8 and binary profiles disjoint", () => {
    expect(() => encodeCompleteProof(binary)).toThrow(ProofError);
    expect(() => encodeCompleteProof(legacy, profile)).toThrow(ProofError);
    expect(() => decodeCompleteProof(standard, profile)).toThrow(ProofError);
    expect(() => decodeCompactProof(compactStandard, profile)).toThrow(ProofError);
    expect(() => decodeCompactProof(compactStandard, "auto" as never)).toThrow(ProofError);
    expect(() => hashF1Leaf(authority, binary)).toThrow(ProofError);
    expect(() => hashBinaryProofLeaf(authority, legacy, scope)).toThrow(ProofError);
  });

  it.each([0, 1, 2, 3, 4, 7])("rejects a noncanonical byte at offset %i before hashing or serialization", (offset) => {
    const bad = Buffer.from(binary.metadata);
    bad[offset] ^= 1;
    expect(() => decodeBinaryMetadata(bad)).toThrow(ProofError);
    expect(() => hashBinaryMetadata(bad)).toThrow(ProofError);
    expect(() => encodeCompleteProof({ ...binary, metadata: bad }, profile)).toThrow(ProofError);
    const wire = encodeCompleteProof(binary, profile);
    wire[100 + offset] ^= 1;
    expect(() => decodeCompleteProof(wire, profile)).toThrow(ProofError);
  });

  it("rejects truncation, surplus bytes, oversized length declarations and unknown versions", () => {
    const bytes = Buffer.from(fixture.vectors[1].metadata, "hex");
    const huge = Buffer.from(bytes);
    huge.writeUInt32LE(0xffffffff, 4);
    for (const bad of [bytes.subarray(0, 31), bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.of(0)]), huge, Buffer.alloc(4097)])
      expect(() => decodeBinaryMetadata(bad)).toThrow(ProofError);
    expect(() => encodeBinaryMetadata({ ...observation, payload: Buffer.alloc(4065) })).toThrow(ProofError);
    expect(() => encodeBinaryMetadata({ ...observation, version: 2 as never })).toThrow(ProofError);
    expect(() => encodeBinaryMetadata({ ...observation, payload: "" as never })).toThrow(ProofError);
  });

  it.each(["sourceId", "observationSequence", "observedSlot"] as const)("requires lossless u64 values for %s", (field) => {
    for (const value of [0n, 1n << 53n, (1n << 64n) - 1n]) {
      const fields = { ...observation, [field]: value };
      expect(decodeBinaryMetadata(encodeBinaryMetadata(fields))).toEqual(fields);
    }
    for (const bad of [-1n, 1n << 64n, 1, "1", null]) expect(() => encodeBinaryMetadata({ ...observation, [field]: bad })).toThrow(ProofError);
  });

  it("handles all 4,096 bytes at a nonzero offset without retaining caller buffers", () => {
    const payload = Buffer.alloc(4064, 255);
    const bytes = encodeBinaryMetadata({ ...observation, payload });
    payload.fill(0);
    expect(bytes).toHaveLength(4096);
    const storage = Buffer.concat([Buffer.of(1), bytes, Buffer.of(2)]);
    const decoded = decodeBinaryMetadata(storage.subarray(1, -1));
    storage.fill(0);
    expect(encodeBinaryMetadata(decoded)).toEqual(bytes);
    expect(Buffer.from(decoded.payload)).toEqual(Buffer.alloc(4064, 255));
  });
});

describe("proof hashing", () => {
  it("reproduces the frozen F1 leaf and root from both existing fixtures", () => {
    const restored = reconstructCompleteProof(decodeCompactProof(compactStandard), context());
    for (const proof of [legacy, restored]) {
      const leaf = hashF1Leaf(authority, proof);
      expect(hex(leaf)).toBe(fixture.legacyLeaf);
      expect(hex(computeProofRoot(leaf, proof.siblings))).toBe(rootFor(authority).toString("hex"));
    }
  });

  it("binds authority, full tags, program, tree, selectors and all metadata bytes", () => {
    const leaf = hashBinaryProofLeaf(authority, binary, scope);
    expect(hashBinaryProofLeaf(key(2), binary, scope)).not.toEqual(leaf);
    for (const field of ["network", "market", "checkpoint"]) {
      expect(hashBinaryProofLeaf(authority, { ...binary, [field]: Buffer.alloc(32) }, scope)).not.toEqual(leaf);
    }
    for (const patch of [{ programAddress: key(2) }, { treeId: Buffer.alloc(32) }, { marketId: 0n }, { checkpointSequence: 0n }, { policyVersion: 0 }])
      expect(hashBinaryProofLeaf(authority, binary, { ...scope, ...patch })).not.toEqual(leaf);
    for (const patch of [{ sourceId: 0n }, { observationSequence: 0n }, { observedSlot: 0n }, { payload: Buffer.of(0) }]) {
      const metadata = encodeBinaryMetadata({ ...observation, ...patch });
      expect(hashBinaryProofLeaf(authority, { ...binary, metadata }, scope)).not.toEqual(leaf);
    }
    const extended = Buffer.from(fixture.vectors[1].metadata, "hex");
    extended[extended.length - 1] ^= 1;
    expect(hex(hashBinaryMetadata(extended))).not.toBe(fixture.vectors[1].metadataHash);
  });

  it("keeps siblings outside the leaf and uses sorted pairs in path order", () => {
    const leaf = hashBinaryProofLeaf(authority, binary, scope);
    const changed = { ...binary, siblings: [...binary.siblings].reverse() };
    expect(hashBinaryProofLeaf(authority, changed, scope)).toEqual(leaf);
    expect(computeProofRoot(leaf, changed.siblings)).not.toEqual(computeProofRoot(leaf, binary.siblings));
    const a = Buffer.alloc(32),
      b = Buffer.alloc(32);
    a[31] = 0x80;
    b[31] = 0x7f;
    expect(computeProofRoot(a, [b])).toEqual(computeProofRoot(b, [a]));
    expect(computeProofRoot(a, Array(64).fill(a))).toHaveLength(32);
  });

  it("rejects malformed hash inputs before returning a digest", () => {
    const short = Buffer.alloc(31);
    expect(() => hashF1Leaf("bad" as never, legacy)).toThrow(ProofError);
    expect(() => hashBinaryProofLeaf(authority, { ...binary, market: short }, scope)).toThrow(ProofError);
    expect(() => hashBinaryProofLeaf(authority, binary, { ...scope, treeVersion: 2 as never })).toThrow(ProofError);
    expect(() => hashBinaryProofLeaf(authority, binary, { ...scope, treeId: short })).toThrow(ProofError);
    expect(() => computeProofRoot(short, binary.siblings)).toThrow(ProofError);
    for (const siblings of [[], [short], [Buffer.alloc(33)], new Array(1), Array(65).fill(binary.market)])
      expect(() => computeProofRoot(binary.market, siblings)).toThrow(ProofError);
  });
});
