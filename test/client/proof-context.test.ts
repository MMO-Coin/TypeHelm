import { describe, expect, it } from "vitest";
import { compactProof, reconstructCompleteProof } from "../../src/proofs/compact.js";
import { decodeCompactProof, decodeCompleteProof, encodeCompactProof, encodeCompleteProof } from "../../src/proofs/encoding.js";
import type { ProofContext, ProofContextRecord } from "../../src/proofs/types.js";
import { parseProof, standard } from "../proof-f1.js";
import { compactStandard, context, key } from "../proof-f2.js";

const mismatch = expect.objectContaining({ code: "CONTEXT_MISMATCH" });
const full = decodeCompleteProof(standard);
const compact = decodeCompactProof(compactStandard);

function rejects(ctx: ProofContext, error = mismatch) {
  expect(() => compactProof(full, ctx)).toThrowError(error);
  expect(() => reconstructCompleteProof(compact, ctx)).toThrowError(error);
}

describe("authenticated market evidence lookup", () => {
  it("round trips the original proof byte for byte at both valid slot boundaries", () => {
    for (const slot of [100n, 199n]) {
      const ctx = { ...context(), slot };
      const encoded = encodeCompactProof(compactProof(full, ctx));
      expect(Buffer.from(encoded)).toEqual(compactStandard);
      const restored = reconstructCompleteProof(decodeCompactProof(encoded), ctx);
      expect(Buffer.from(encodeCompleteProof(restored))).toEqual(standard);
    }
  });

  it("rejects missing, ambiguous and out-of-window records in both directions", () => {
    const ctx = context();
    rejects({ ...ctx, records: [] }, expect.objectContaining({ code: "CONTEXT_UNAVAILABLE" }));
    rejects({ ...ctx, records: [...ctx.records, ...ctx.records] });
    for (const slot of [99n, 200n, -1n, 1n << 64n]) rejects({ ...ctx, slot });
  });

  it.each(["network", "market", "checkpoint"] as const)("refuses to discard a mismatched F1 %s tag", (field) => {
    const changed = parseProof(Buffer.from(standard));
    changed[field][0] ^= 1;
    expect(() => compactProof(changed, context())).toThrowError(mismatch);
  });

  it.each([0, 8, 16])("rejects an altered selector at F2 offset %i", (offset) => {
    const changed = Buffer.from(compactStandard);
    changed[offset] ^= 1;
    expect(() => reconstructCompleteProof(decodeCompactProof(changed), context())).toThrowError(mismatch);
  });

  it.each([
    ["owner", key(33)],
    ["address", key(33)],
    ["network", Buffer.alloc(32)],
    ["market", Buffer.alloc(31)],
    ["checkpoint", Buffer.alloc(33)],
    ["domain", "application-history"],
    ["domain", "transaction-history"],
    ["marketId", 12n],
    ["checkpointSequence", 13n],
    ["policyVersion", 17],
    ["treeId", Buffer.alloc(32)],
    ["root", Buffer.alloc(32)],
    ["treeVersion", 2],
    ["depth", 9],
    ["status", "pending"],
    ["status", "revoked"],
    ["validFromSlot", -1n],
    ["validUntilSlot", 1n << 64n],
  ] as const)("checks record %s against the trusted scope", (field, value) => {
    const ctx = context();
    const record = { ...ctx.records[0], [field]: value } as ProofContextRecord;
    rejects({ ...ctx, records: [record] });
  });

  it("rejects a matching proof and record outside the independently requested market", () => {
    const ctx = context();
    rejects({ ...ctx, expected: { ...ctx.expected, marketId: 42n } });
  });

  it("returns independent copies in both directions", () => {
    const ctx = context();
    const input = parseProof(Buffer.from(standard));
    const result = compactProof(input, ctx);
    input.metadata.fill(0);
    input.siblings[0].fill(0);
    expect(Buffer.from(encodeCompactProof(result))).toEqual(compactStandard);
    const restored = reconstructCompleteProof(result, ctx);
    for (const bytes of [ctx.records[0].market, ctx.records[0].checkpoint, ctx.records[0].network, result.metadata, result.siblings[0]])
      Uint8Array.prototype.fill.call(bytes, 0);
    expect(Buffer.from(encodeCompleteProof(restored))).toEqual(standard);
  });

  it("preserves evidence bytes without claiming membership or replacing a changed sibling", () => {
    const bytes = Buffer.from(compactStandard);
    bytes[60] ^= 1;
    const restored = reconstructCompleteProof(decodeCompactProof(bytes), context());
    const expected = Buffer.from(standard);
    expected[136] ^= 1;
    expect(Buffer.from(encodeCompleteProof(restored))).toEqual(expected);
  });
});
