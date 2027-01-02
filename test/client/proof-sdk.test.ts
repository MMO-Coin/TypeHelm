import { AccountRole, getAddressEncoder } from "@solana/kit";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import * as sdk from "@typehelm/cli/proofs";
import { baseline } from "../../scripts/check-execution-baseline.ts";
import { standard } from "../proof-f1.js";
import { compactStandard, reference } from "../proof-f2.js";
import { planningInput } from "../proof-planning.js";

describe("public proof SDK compatibility", () => {
  it("keeps proof formats independent of transaction versions and transport routes", () => {
    expectTypeOf<sdk.ProofFormat>().toEqualTypeOf<"F1" | "F2">();
    expectTypeOf<sdk.MetadataProfile>().toEqualTypeOf<"utf8" | "binary-v1">();
    expectTypeOf<sdk.HybridSelection["route"]>().toEqualTypeOf<"direct" | "checkpoint" | "temporary" | "incremental">();
    expect(sdk.F1_LIMITS).toMatchObject({ headerBytes: 96, discriminatorBytes: 8, minMetadataBytes: 32, maxMetadataBytes: 4096, minDepth: 1, maxDepth: 64 });
    expect([sdk.CHECKPOINT_SPACE, sdk.PROOF_BUFFER_SPACE, sdk.OBSERVATION_DEPTH, sdk.MARKET_DEPTH]).toEqual([120, 6408, 9, 14]);
  });

  it("preserves the complete and compact reference bytes through the public entry point", async () => {
    const { F1, F2, depth, metadataBytes } = baseline.payload;
    const { claim } = await planningInput(0);
    expect(standard).toHaveLength(F1);
    expect(compactStandard).toHaveLength(F2);
    const full = sdk.decodeCompleteProof(standard);
    const compact = sdk.decodeCompactProof(compactStandard);
    expect(sdk.estimateProofSize("F1", metadataBytes, depth)).toBe(F1);
    expect(sdk.estimateProofSize("F2", metadataBytes, depth)).toBe(F2);
    expect(Buffer.from(sdk.encodeCompactProof(sdk.compactProof(full, claim.context)))).toEqual(compactStandard);
    expect(Buffer.from(sdk.encodeCompleteProof(sdk.reconstructCompleteProof(compact, claim.context)))).toEqual(standard);
    const direct = await sdk.proofInstructions(claim);
    const restored = await sdk.proofInstructions({ ...claim, inputFormat: "F2", proof: compact });
    expect(restored.instructions).toEqual(direct.instructions);
    expect(sdk.computeProofRoot(restored.leaf, compact.siblings)).toEqual(claim.context.expected.root);
    expect(() => sdk.reconstructCompleteProof(compact, { ...claim.context, slot: claim.context.records[0].validUntilSlot })).toThrowError(
      expect.objectContaining({ code: "CONTEXT_MISMATCH" }),
    );
  });

  it("keeps the binary metadata codec and digest separate from UTF-8", () => {
    const { vectors } = JSON.parse(readFileSync(new URL("../fixtures/transactions/proof-metadata.json", import.meta.url), "utf8"));
    for (const v of vectors) {
      const bytes = Buffer.from(v.metadata, "hex");
      expect(Buffer.from(sdk.encodeBinaryMetadata(sdk.decodeBinaryMetadata(bytes)))).toEqual(bytes);
      expect(Buffer.from(sdk.hashBinaryMetadata(bytes)).toString("hex")).toBe(v.metadataHash);
      expect(() => sdk.encodeCompleteProof({ ...sdk.decodeCompleteProof(standard), metadata: bytes })).toThrowError(sdk.ProofError);
    }
  });

  it.each([0, 1] as const)("keeps the v%i checkpoint read-only with exactly nine lower siblings", async (version) => {
    const input = { ...(await planningInput(0)), version };
    const { programAddress, context } = input.claim;
    const rentLamports = 1800000n;
    const pub = (await sdk.planCheckpointPublication(input, { programAddress, rentLamports, maxRentLamports: rentLamports })).selected!;
    const data = Buffer.alloc(120);
    createHash("sha256").update("account:SharedCheckpoint").digest().copy(data, 0, 0, 8);
    data.set(pub.request.instructions[0].data!.subarray(8, 72), 8);
    data.set(getAddressEncoder().encode(input.feePayer), 72);
    data.writeBigUInt64LE(context.slot, 104);
    data.writeBigUInt64LE(context.records[0].validUntilSlot, 112);
    const account = { address: pub.cache, programAddress, executable: false, data, slot: context.slot + 1n };
    const selected = (await sdk.planHybridProofExecution(input, { checkpoint: account })).selected;
    if (selected?.route !== "checkpoint") throw Error("Expected a checkpoint claim");
    expect(selected.version).toBe(version);
    const instruction = selected.plan.request.instructions[0];
    expect(instruction.accounts![3]).toEqual({ address: pub.cache, role: AccountRole.READONLY });
    const expected = Buffer.from(standard.subarray(96, 96 + baseline.payload.checkpoint));
    expected.writeUInt32LE(9, 4 + baseline.payload.metadataBytes);
    expect(Buffer.from(instruction.data!.subarray(8))).toEqual(expected);
    await expect(sdk.planHybridProofExecution(input, { checkpoint: { ...account, slot: context.records[0].validUntilSlot } })).rejects.toMatchObject({
      code: "CONTEXT_MISMATCH",
    });
  });

  it("keeps route pins and does not start a paid session on overflow", async () => {
    const input = await planningInput(5);
    expect((await sdk.planHybridProofExecution({ ...input, mode: "fixed" })).selected).toMatchObject({
      route: "direct",
      format: "F2",
      version: 0,
      transactionCount: 1,
    });
    expect((await sdk.planHybridProofExecution(input)).selected).toMatchObject({ route: "direct", format: "F1", version: 1, transactionCount: 1 });
    expect((await sdk.planHybridProofExecution({ ...input, version: 0, format: "F1" })).status).toBe("blocked");
    const large = await planningInput(0, "utf8", sdk.decodeCompleteProof(reference(64, 4096).complete));
    expect(await sdk.planHybridProofExecution(large)).toMatchObject({ status: "blocked", selected: null });
    await expect(sdk.planHybridProofExecution({ ...input, version: 2 as sdk.ProofExecutionRequest["version"] })).rejects.toMatchObject({
      code: "UNSUPPORTED_TRANSACTION_VERSION",
    });
  });
});
