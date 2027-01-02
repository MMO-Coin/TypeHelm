import { AccountRole, blockhash, compileTransaction, getTransactionEncoder } from "@solana/kit";
import { describe, it, expect, vi } from "vitest";
import { decodeCompactProof, decodeCompleteProof } from "../../src/proofs/encoding.js";
import { encodeBinaryMetadata } from "../../src/proofs/metadata.js";
import { planProofExecution, type ProofExecutionRequest } from "../../src/proofs/planner.js";
import { buildTransactionMessage, getTransactionLimits, prepareTransaction, type TransactionPreparationRpc } from "../../src/transactions.js";
import { standard } from "../proof-f1.js";
import { compactStandard, key, reference } from "../proof-f2.js";
import { capabilities, genesis, planningInput } from "../proof-planning.js";

const lifetime = { blockhash: blockhash(genesis), lastValidBlockHeight: 200n };
const sized = (length: number) => decodeCompleteProof(reference(23, length).complete);
async function selected(input: ProofExecutionRequest) {
  const plan = await planProofExecution(input);
  if (!plan.selected) throw new Error("No eligible proof execution candidate");
  const result = plan.selected;
  const packet = compileTransaction(buildTransactionMessage(result.request, lifetime));
  expect(getTransactionEncoder().encode(packet).length).toBe(result.size.wireBytes);
  return result;
}

describe("automatic proof execution planning", () => {
  it("reproduces all four reference packets and chooses the first fitting v0 envelope", async () => {
    const input = await planningInput();
    const plan = await planProofExecution({ ...input, mode: "fixed" });
    expect(plan.candidates.map((c) => [c.version, c.format, c.size?.wireBytes, c.eligible])).toEqual([
      [0, "F1", 1284, false],
      [0, "F2", 1208, true],
      [1, "F1", 1294, true],
      [1, "F2", 1218, true],
    ]);
    expect(plan.selected).toMatchObject({ version: 0, format: "F2", proofBytes: 796, size: { remainingBytes: 24 }, preparation: null });
    expect(Buffer.from(plan.selected!.request.instructions[0].data!.subarray(8))).toEqual(compactStandard);
    const small = await selected(await planningInput(0));
    expect(small).toMatchObject({ version: 0, format: "F1", preparation: { minContextSlot: 150n }, validUntilSlot: 200n });
    expect(Buffer.from(small.request.instructions[0].data!.subarray(8))).toEqual(standard);
  });

  it("reserves the P0 budget and reproduces the final prepared wire on both versions", async () => {
    for (const extra of [4, 5]) {
      const input = await planningInput(extra);
      const result = await selected(input);
      expect(result).toMatchObject(
        extra === 4 ? { version: 0, format: "F2", size: { wireBytes: 1215 } } : { version: 1, format: "F1", size: { wireBytes: 1294 } },
      );
      const reply = (value: unknown) => ({ send: async () => value });
      const simulateTransaction = vi.fn(() =>
        reply({ context: { slot: 151n }, value: { err: null, fee: 5000n, unitsConsumed: 40000n, loadedAccountsDataSize: 3000 } }),
      );
      const rpc = {
        getGenesisHash: () => reply(genesis),
        getAccountInfo: () =>
          reply({
            context: { slot: 151n },
            value: { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] },
          }),
        simulateTransaction,
      } as unknown as TransactionPreparationRpc;
      const prepared = await prepareTransaction(rpc, result.request, { ...result.preparation!, lifetime });
      expect(prepared.size.wireBytes).toBe(result.size.wireBytes);
      expect(simulateTransaction).toHaveBeenCalledTimes(2);
    }
  });

  it("keeps the frozen two-account verifier independent of evidence and never invents F2 support", async () => {
    const input = await planningInput(0);
    const claim = {
      verifier: "f1" as const,
      authority: input.claim.authority,
      programAddress: input.claim.programAddress,
      claimed: false,
      proof: input.claim.proof,
      root: input.claim.context.expected.root,
    };
    const result = await selected({ ...input, claim, mode: "fixed" });
    expect(result.size.wireBytes).toBe(1086);
    expect(result.request.instructions[0].accounts).toHaveLength(2);
    expect(await planProofExecution({ ...input, claim, format: "F2", version: 0 })).toMatchObject({
      status: "blocked",
      selected: null,
      candidates: [{ reason: "PROOF_FORMAT_UNSUPPORTED" }],
    });
  });

  it.each([
    [0, 56, 1232],
    [1, 2910, 4096],
  ] as const)("enforces the exact v%i boundary and reports one byte over", async (version, n, max) => {
    const input = await planningInput(5, "utf8", sized(n));
    const policy = { mode: "fixed", format: "F2", version } as const;
    expect((await selected({ ...input, ...policy })).size).toMatchObject({ wireBytes: max, remainingBytes: 0 });
    const larger = await planningInput(5, "utf8", sized(n + 1));
    expect(await planProofExecution({ ...larger, ...policy })).toMatchObject({
      status: "blocked",
      selected: null,
      candidates: [{ reason: "TRANSACTION_TOO_LARGE", size: { remainingBytes: -1 } }],
    });
  });

  it("keeps all atomic instructions, context accounts and signer slots when a sponsor pays", async () => {
    const input = await planningInput();
    const sponsor = key(44),
      coSigner = key(45);
    const before = [{ programAddress: key(60), accounts: [{ address: coSigner, role: AccountRole.READONLY_SIGNER }], data: Buffer.of(7) }];
    const after = [{ programAddress: key(61), data: Buffer.of(9) }];
    const request = { ...input, feePayer: sponsor, localSigners: [sponsor, input.feePayer, coSigner], before, after };
    const result = await selected(request);
    expect(result.size).toMatchObject({ version: 1, signatureCount: 3, instructionCount: 3 });
    expect(result.request.instructions.map((i) => i.programAddress)).toEqual([key(60), input.claim.programAddress, key(61)]);
    expect(result.request.instructions[1].accounts?.[0]).toEqual({ address: input.feePayer, role: AccountRole.READONLY_SIGNER });
    const missing = await planProofExecution({ ...request, localSigners: [sponsor, coSigner] });
    expect(missing.candidates.every((c) => !c.eligible && c.reason === "MISSING_REQUIRED_SIGNER")).toBe(true);
  });

  it("only uses existing lookup tables when they reduce the v0 packet", async () => {
    const input = await planningInput();
    const table = { address: key(75), keys: input.claim.extraAccounts.map((a) => a.address) };
    const lookupSnapshot = { slot: 150n, tables: [table] };
    const v0 = { ...input.v0, lookupSnapshot };
    const result = await selected({ ...input, v0 });
    expect(result).toMatchObject({ version: 0, format: "F1", size: { lookupAccountCount: 5, wireBytes: 1203 } });
    expect(result.request.lookupTables).toEqual([table.address]);
    const v1 = await selected({ ...input, v0, version: 1 });
    expect(v1.request.lookupTables).toBeUndefined();
    table.keys.splice(1);
    const direct = await selected({ ...input, v0, mode: "fixed" });
    expect(direct.request.lookupSnapshot).toBeUndefined();
    expect(direct.size.lookupBytes).toBe(0);
  });

  it("honors provider ceilings, explicit versions, unknown activation and unqualified RPC operations", async () => {
    const input = await planningInput();
    const v1 = { ...input.v1, capabilities: capabilities(1, { limits: getTransactionLimits(1, 1250) }) };
    expect(await selected({ ...input, v1 })).toMatchObject({ version: 1, format: "F2", size: { remainingBytes: 32 } });
    expect((await planProofExecution({ ...input, version: 0 })).status).toBe("blocked");
    for (const [cap, reason] of [
      [capabilities(1, { cluster: "unknown" }), "CLUSTER_VERSION_UNSUPPORTED"],
      [capabilities(1, { rpc: { ...v1.capabilities.rpc, submit: "unknown" } }), "RPC_VERSION_UNSUPPORTED"],
      [capabilities(1, { genesisHash: key(97) }), "CLUSTER_MISMATCH"],
      [capabilities(0), "UNSUPPORTED_TRANSACTION_VERSION"],
    ] as const) {
      const result = await planProofExecution({ ...input, version: 1, format: "F1", v1: { ...v1, capabilities: cap } });
      expect(result).toMatchObject({ status: "blocked", candidates: [{ reason }] });
    }
    expect(await planProofExecution({ ...input, v1: undefined, version: 1, format: "F2" })).toMatchObject({
      status: "blocked",
      candidates: [{ reason: "CAPABILITIES_UNAVAILABLE" }],
    });
  });

  it("requires wallet co-signing support without calling the wallet", async () => {
    const input = await planningInput();
    const wallet = {
      address: key(40),
      operation: "signTransaction" as const,
      features: { "solana:signTransaction": { supportedTransactionVersions: [1], signTransaction: vi.fn() } },
    };
    const request = { ...input, feePayer: wallet.address, version: 1 as const, v1: { ...input.v1, capabilities: capabilities(1, { wallets: ["supported"] }) } };
    expect((await planProofExecution({ ...request, wallets: [wallet] })).status).toBe("blocked");
    expect((await selected({ ...request, wallets: [{ ...wallet, partialSigning: true }] })).size.signatureCount).toBe(2);
    expect((await planProofExecution({ ...request, wallets: [{ ...wallet, partialSigning: true, maxWireBytes: 1100 }] })).status).toBe("blocked");
    expect(wallet.features["solana:signTransaction"].signTransaction).not.toHaveBeenCalled();
  });

  it("accounts for fee units, unknown quotes and caps without reducing a bid", async () => {
    const input = await planningInput(0);
    const v0 = { ...input.v0, computeUnitLimit: 400000, microLamportsPerCU: 1250n, baseFeeLamports: 5000n };
    const request = { ...input, v0, version: 0 as const, format: "F2" as const, maxTransactionFeeLamports: 5500n };
    expect((await selected(request)).fees).toMatchObject({ priorityFeeLamports: 500n, transactionFeeLamports: 5500n });
    expect(await planProofExecution({ ...request, maxPriorityFeeLamports: 499n })).toMatchObject({
      status: "blocked",
      candidates: [{ reason: "FEE_CAP_EXCEEDED" }],
    });
    expect(await planProofExecution({ ...request, v0: input.v0 })).toMatchObject({ status: "blocked", candidates: [{ reason: "FEE_UNAVAILABLE" }] });
    const v1 = { ...input.v1, priorityFeeLamports: 501n, baseFeeLamports: 5000n };
    expect(await planProofExecution({ ...request, v1, version: 1 })).toMatchObject({ status: "blocked", candidates: [{ reason: "FEE_CAP_EXCEEDED" }] });
  });

  it("reconstructs compact input and verifies opaque metadata against its authenticated root", async () => {
    const metadata = encodeBinaryMetadata({ version: 1, sourceId: 1n, observedSlot: 2n, observationSequence: 3n, payload: Buffer.of(255, 0) });
    const input = await planningInput(5, "binary-v1", { ...sized(32), metadata });
    const first = await selected({ ...input, format: "F2" });
    const packed = decodeCompactProof(first.request.instructions[0].data!.subarray(8), "binary-v1");
    const claim = { ...input.claim, proof: packed, inputFormat: "F2" as const };
    const complete = await selected({ ...input, claim, format: "F1" });
    expect(decodeCompleteProof(complete.request.instructions[0].data!.subarray(8), "binary-v1")).toEqual(input.claim.proof);
    await expect(planProofExecution({ ...input, claim: { ...claim, proof: { ...packed, marketId: 12n } } })).rejects.toMatchObject({
      code: "CONTEXT_MISMATCH",
    });
  });

  it("never falls back across expired evidence, wrong addresses, altered siblings or consumed claims", async () => {
    const input = await planningInput();
    const { claim } = input;
    const ctx = claim.context;
    const wrong = { ...ctx, expected: { ...ctx.expected, recordAddress: key(42) }, records: [{ ...ctx.records[0], address: key(42) }] };
    for (const patch of [
      { claimed: true },
      { context: { ...ctx, records: [] } },
      { context: { ...ctx, slot: 200n } },
      { context: wrong },
      { authority: key(4) },
      { proof: { ...claim.proof, siblings: [Buffer.alloc(32), ...claim.proof.siblings.slice(1)] } },
    ]) {
      await expect(planProofExecution({ ...input, claim: { ...claim, ...patch } })).rejects.toMatchObject({ name: "ProofError" });
    }
  });

  it("reports oversized structural proofs without splitting or truncating them", async () => {
    const input = await planningInput(5, "utf8", decodeCompleteProof(reference(64, 4096).complete));
    const plan = await planProofExecution(input);
    expect(plan.status).toBe("blocked");
    expect(plan.candidates).toHaveLength(4);
    expect(plan.candidates.every((c) => !c.eligible && c.reason === "TRANSACTION_TOO_LARGE" && c.size!.remainingBytes < 0)).toBe(true);
  });

  it("uses the newest observed slot and refuses expired evidence across fallback versions", async () => {
    const input = await planningInput();
    const lookupSnapshot = { slot: 199n, tables: [{ address: key(75), keys: input.claim.extraAccounts.map((a) => a.address) }] };
    const v0 = { ...input.v0, lookupSnapshot };
    const planned = await planProofExecution({ ...input, v0 });
    expect(planned.selected).toMatchObject({ version: 0, proofBytes: 872, preparation: { minContextSlot: 199n } });
    expect(planned.candidates.slice(0, 2).map((c) => c.size?.wireBytes)).toEqual([1203, 1127]);
    lookupSnapshot.slot = 200n;
    await expect(planProofExecution({ ...input, v0 })).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
  });

  it("blocks privilege promotion of the evidence account anywhere in the batch", async () => {
    const input = await planningInput();
    const address = input.claim.context.expected.recordAddress;
    const after = [{ programAddress: key(29), accounts: [{ address, role: AccountRole.WRITABLE }] }];
    const result = await planProofExecution({ ...input, after });
    expect(result.status).toBe("blocked");
    expect(result.candidates.every((c) => !c.eligible && c.reason === "INVALID_RESOURCE_CONFIG")).toBe(true);
  });

  it("reports account limits and does not revive a disabled or malformed route", async () => {
    const input = await planningInput(62);
    const result = await planProofExecution(input);
    expect(result.candidates.every((c) => !c.eligible && c.reason === "ACCOUNT_LIMIT_EXCEEDED")).toBe(true);
    await expect(planProofExecution({ ...input, version: 2 as never })).rejects.toMatchObject({ code: "UNSUPPORTED_TRANSACTION_VERSION" });
    await expect(planProofExecution({ ...input, format: "F3" as never })).rejects.toMatchObject({ code: "INVALID_PROOF_FORMAT" });
  });

  it("snapshots mutable caller data before deriving addresses", async () => {
    const input = await planningInput();
    const data = Buffer.of(7);
    const pending = planProofExecution({ ...input, before: [{ programAddress: key(92), data }] });
    input.claim.context.records[0].status = "revoked";
    input.claim.extraAccounts.length = 0;
    data.fill(0);
    const plan = await pending;
    expect(plan.selected?.request.instructions[0].data?.[0]).toBe(7);
    expect(plan.selected?.request.instructions[1].accounts).toHaveLength(8);
  });
});
