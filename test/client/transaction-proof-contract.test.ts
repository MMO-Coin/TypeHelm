import { getAddressDecoder } from "@solana/kit";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ProofFormatError } from "../../src/proofs/errors.js";
import { F1_LIMITS, getF1Layout } from "../../src/proofs/limits.js";
import type { CompleteProof } from "../../src/proofs/types.js";
import { fixture, parseProof, rootFor, standard } from "../proof-f1.js";

describe("F1 canonical layout", () => {
  it("pins the exact standard proof offsets and the synthetic root for the first v1 signer", () => {
    expect(Buffer.from(fixture.discriminator).toString("hex")).toBe("3ec6d6c1d59f6cd2");
    expect(createHash("sha256").update(standard).digest("hex")).toBe("ac7b377f336c5444f151510055d25266f70b1a10144a6725a514e5b601c6f705");
    const proof: CompleteProof = parseProof(standard);
    const layout = getF1Layout(proof.metadata.length, proof.siblings.length, standard.length);
    expect(layout).toEqual({ metadataOffset: 100, depthOffset: 132, siblingsOffset: 136, proofBytes: 872, instructionBytes: 880 });
    expect(standard.readUInt32LE(F1_LIMITS.headerBytes)).toBe(32);
    expect(standard.readUInt32LE(layout.depthOffset)).toBe(23);
    expect([proof.network, proof.market, proof.checkpoint, ...proof.siblings].every((tag) => tag.length === F1_LIMITS.hashBytes)).toBe(true);
    expect(rootFor(getAddressDecoder().decode(new Uint8Array(32).fill(1))).toString("hex")).toBe(
      "c7b5eb2e9fd71e340264168482b558f81512fda7f2d61879be69cfdbdc75e935",
    );
  });

  it.each(fixture.vectors)("matches the independent depth $depth and $metadataBytes byte vector", ({ metadataBytes, depth, proofBytes }) => {
    const layout = getF1Layout(metadataBytes, depth, proofBytes);
    expect(layout.proofBytes).toBe(proofBytes);
    expect(layout.instructionBytes).toBe(proofBytes + fixture.discriminator.length);
  });

  it("counts UTF-8 bytes and keeps proof bounds independent of packet limits", () => {
    const text = "é".repeat(16);
    expect(getF1Layout(Buffer.byteLength(text), 1).proofBytes).toBe(168);
    expect(() => getF1Layout(text.length, 1)).toThrow(ProofFormatError);
    expect(getF1Layout(4096, 64).proofBytes).toBe(6248);
  });

  it.each([31, 4097, 32.5, NaN, Infinity, 0xffffffff])("rejects an invalid metadata byte count %s", (length) => {
    expect(() => getF1Layout(length, 23)).toThrowError(expect.objectContaining({ code: "INVALID_METADATA_LENGTH", min: 32, max: 4096 }));
  });
  it.each([0, 65, 1.5, NaN, Infinity, 0xffffffff])("rejects an invalid sibling count %s", (depth) => {
    expect(() => getF1Layout(32, depth)).toThrowError(expect.objectContaining({ code: "INVALID_PROOF_DEPTH", min: 1, max: 64 }));
  });
  it.each([871, 873, 880])("requires exact consumption without a discriminator (%i bytes)", (length) => {
    expect(() => getF1Layout(32, 23, length)).toThrowError(expect.objectContaining({ code: "INVALID_PROOF_LENGTH", actual: length, min: 872, max: 872 }));
  });
});
