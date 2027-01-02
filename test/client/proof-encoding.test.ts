import { AccountRole, blockhash, compileTransaction, getTransactionEncoder } from "@solana/kit";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeCompactProof, decodeCompleteProof, decodeProof, encodeCompactProof, encodeCompleteProof } from "../../src/proofs/encoding.js";
import { ProofError } from "../../src/proofs/errors.js";
import { estimateProofSize } from "../../src/proofs/limits.js";
import { estimateTransactionSize } from "../../src/transactions.js";
import { fixture as f1, parseProof, standard } from "../proof-f1.js";
import { compactStandard, fixture, key, reference, selectors } from "../proof-f2.js";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const path = parseProof(standard);
const compact = { ...selectors, metadata: path.metadata, siblings: path.siblings };

describe("canonical proof payloads", () => {
  it.each(fixture.vectors)("matches the depth $depth, metadata $metadataBytes reference pair", (vector) => {
    const { depth, metadataBytes } = vector;
    const expected = reference(depth, metadataBytes);
    const full = parseProof(expected.complete);
    const a = encodeCompleteProof(full);
    const b = encodeCompactProof({ ...selectors, metadata: full.metadata, siblings: full.siblings });
    expect(Buffer.from(a)).toEqual(expected.complete);
    expect(Buffer.from(b)).toEqual(expected.compact);
    expect(digest(a)).toBe(f1.vectors.find((v) => v.depth === depth && v.metadataBytes === metadataBytes)!.sha256);
    expect(digest(b)).toBe(vector.sha256);
    expect(b.length).toBe(vector.proofBytes);
    expect(a.length - b.length).toBe(76);
    expect(estimateProofSize("F1", metadataBytes, depth)).toBe(a.length);
    expect(estimateProofSize("F2", metadataBytes, depth)).toBe(b.length);
    expect(encodeCompleteProof(decodeCompleteProof(a))).toEqual(a);
    expect(encodeCompactProof(decodeCompactProof(b))).toEqual(b);
  });

  it("keeps the lengths and 23 siblings intact after the 20-byte header", () => {
    expect(compactStandard).toHaveLength(796);
    expect(compactStandard.subarray(0, 20).toString("hex")).toBe("0102030405060708090a0b0c0d0e0f1011121314");
    expect(compactStandard.subarray(20)).toEqual(standard.subarray(96));
    expect(compactStandard.readUInt32LE(20)).toBe(32);
    expect(compactStandard.readUInt32LE(56)).toBe(23);
    expect(decodeCompactProof(compactStandard)).toMatchObject(selectors);
  });

  it("round trips the entire unsigned integer range without number coercion", () => {
    for (const n of [0n, 1n << 53n, (1n << 64n) - 1n]) {
      const header = { marketId: n, checkpointSequence: n, policyVersion: Number(n & 0xffffffffn) };
      expect(decodeCompactProof(encodeCompactProof({ ...compact, ...header }))).toMatchObject(header);
    }
    for (const field of ["marketId", "checkpointSequence"]) {
      for (const value of [-1n, 1n << 64n, 1, "1", undefined]) expect(() => encodeCompactProof({ ...compact, [field]: value })).toThrow(ProofError);
    }
    for (const policyVersion of [-1, 1.5, 2 ** 32, Infinity, NaN]) expect(() => encodeCompactProof({ ...compact, policyVersion })).toThrow(ProofError);
  });

  it("requires an explicit supported format", () => {
    expect(() => decodeProof("F3" as never, compactStandard)).toThrowError(expect.objectContaining({ code: "INVALID_PROOF_FORMAT" }));
    expect(() => estimateProofSize("F3" as never, 32, 23)).toThrow(ProofError);
    expect(() => decodeCompleteProof(compactStandard)).toThrow(ProofError);
    expect(() => decodeCompactProof(standard)).toThrow(ProofError);
  });

  it.each(["F1", "F2"] as const)("rejects noncanonical %s framing before slicing", (format) => {
    const data = format === "F1" ? standard : compactStandard;
    const offset = format === "F1" ? 96 : 20;
    const bad = (at: number, n: number) => {
      const copy = Buffer.from(data);
      copy.writeUInt32LE(n, at);
      return copy;
    };
    for (const end of [0, offset - 1, offset + 3, offset + 35, offset + 39, data.length - 1])
      expect(() => decodeProof(format, data.subarray(0, end))).toThrow(ProofError);
    for (const n of [0, 31, 4097, 0xffffffff])
      expect(() => decodeProof(format, bad(offset, n))).toThrowError(expect.objectContaining({ code: "INVALID_METADATA_LENGTH" }));
    for (const n of [0, 65, 0xffffffff])
      expect(() => decodeProof(format, bad(offset + 36, n))).toThrowError(expect.objectContaining({ code: "INVALID_PROOF_DEPTH" }));
    for (const bytes of [bad(offset + 36, 22), Buffer.concat([data, Buffer.of(0)]), new Uint8Array(6249)])
      expect(() => decodeProof(format, bytes)).toThrowError(expect.objectContaining({ code: "INVALID_PROOF_LENGTH" }));
    const invalid = Buffer.from(data);
    invalid[offset + 4] = 0xff;
    expect(() => decodeProof(format, invalid)).toThrowError(expect.objectContaining({ code: "NON_CANONICAL_PROOF" }));
  });

  it("validates metadata and every hash before encoding", () => {
    for (const field of ["network", "market", "checkpoint"]) expect(() => encodeCompleteProof({ ...path, [field]: Buffer.alloc(31) })).toThrow(ProofError);
    for (const siblings of [[], Array(65).fill(path.network), [Buffer.alloc(31)], [Buffer.alloc(33)], new Array(1)]) {
      expect(() => encodeCompactProof({ ...compact, siblings })).toThrow(ProofError);
      expect(() => encodeCompleteProof({ ...path, siblings })).toThrow(ProofError);
    }
    for (const metadata of [Buffer.alloc(31), Buffer.alloc(4097), Buffer.alloc(32, 0xff)]) {
      expect(() => encodeCompactProof({ ...compact, metadata })).toThrow(ProofError);
      expect(() => encodeCompleteProof({ ...path, metadata })).toThrow(ProofError);
    }
  });

  it("preserves UTF-8 bytes, including a BOM and embedded NUL, without retaining input buffers", () => {
    const metadata = Buffer.from("\uFEFFé\0".repeat(8));
    const bytes = encodeCompactProof({ ...compact, metadata });
    const backing = Buffer.concat([Buffer.of(1), bytes, Buffer.of(2)]);
    const decoded = decodeCompactProof(backing.subarray(1, -1));
    backing.fill(0);
    expect(Buffer.from(decoded.metadata)).toEqual(metadata);
    expect(encodeCompactProof(decoded)).toEqual(bytes);
  });

  it("measures the wire cost of additional read-only context accounts with Kit", () => {
    // Placeholder discriminator for size only. No executable F2 instruction exists yet.
    const accounts = Array.from({ length: 11 }, (_, i) => ({
      address: key(i + 1),
      role: i === 0 ? AccountRole.WRITABLE_SIGNER : i === 1 ? AccountRole.WRITABLE : AccountRole.READONLY,
    }));
    const data = Buffer.concat([Buffer.alloc(8), encodeCompactProof(compact)]);
    const lifetimeConstraint = { blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 10n };
    const config = { computeUnitLimit: 400000, loadedAccountsDataSizeLimit: 8000000 };
    for (const version of [0, 1] as const) {
      const baseline = version === 0 ? f1.standardWire[0].v0 : f1.standardWire[0].v1;
      for (const extra of [0, 1, 2, 3]) {
        const instructions = [{ programAddress: key(100), accounts: accounts.slice(0, 8 + extra), data }];
        const base = { feePayer: { address: key(1) }, instructions, lifetimeConstraint };
        const tx = compileTransaction(version === 0 ? { ...base, version } : { ...base, version, config });
        const wire = getTransactionEncoder().encode(tx);
        const request = { feePayer: key(1), instructions };
        const report = estimateTransactionSize(version === 0 ? request : { ...request, version, ...config }, lifetimeConstraint);
        expect(report.wireBytes).toBe(wire.length);
        expect(baseline - wire.length).toBe(76 - 33 * extra);
      }
    }
  });
});
