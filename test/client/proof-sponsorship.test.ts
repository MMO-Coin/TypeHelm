import { blockhash, generateKeyPairSigner, getSignatureFromTransaction, getTransactionDecoder } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { planSponsoredProofExecution } from "../../src/proofs/sponsorship.js";
import { confirmSubmittedTransaction, signPreparedTransaction, submitAndConfirmTransaction, type TransactionPreparationRpc } from "../../src/transactions.js";
import { key } from "../proof-f2.js";
import { planningInput, genesis, capabilities } from "../proof-planning.js";

const reply = (value: unknown) => ({ send: async () => value });
const response = (value: unknown, slot = 150n) => reply({ context: { slot }, value });
const confirmed = () => response([{ slot: 151n, confirmationStatus: "confirmed", err: null }], 152n);
const simulation = (fee = 10000n, slot = 150n) => response({ err: null, fee, unitsConsumed: 50000n, loadedAccountsDataSize: 64000 }, slot);

async function setup(version: 0 | 1 = 0) {
  const sponsor = await generateKeyPairSigner(),
    authority = await generateKeyPairSigner();
  const input = await planningInput(0, "utf8", undefined, authority.address);
  const request = {
    ...input,
    version,
    feePayer: sponsor.address,
    localSigners: [sponsor.address, authority.address],
    v0: { ...input.v0, baseFeeLamports: 10000n },
    v1: { ...input.v1, baseFeeLamports: 10000n },
  };
  const policy = {
    sponsor: sponsor.address,
    authority: authority.address,
    expectedGenesisHash: genesis,
    programAddress: input.claim.programAddress,
    maxPriorityFeeLamports: 10n,
    maxTotalFeeLamports: 10100n,
  };
  const methods = {
    getGenesisHash: () => reply(genesis),
    getAccountInfo: () => response({ owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] }),
    getBlockHeight: () => reply(300n),
    getLatestBlockhash: vi.fn(() => response({ blockhash: blockhash(genesis), lastValidBlockHeight: 500n })),
    simulateTransaction: vi.fn(() => simulation()),
    sendTransaction: vi.fn((wire: string) => reply(getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(wire, "base64"))))),
    getSignatureStatuses: vi.fn(confirmed),
  };
  const rpc = methods as unknown as TransactionPreparationRpc;
  const submission = {
    rpcEvidence: { rpc, genesisHash: genesis, version, operations: { submit: true, confirm: true } },
    pollIntervalMs: 1,
    confirmationTimeoutMs: 1000,
  };
  const result = await planSponsoredProofExecution(request, policy);
  if (result.status !== "planned") throw new Error("Expected sponsored plan");
  return { request, policy, methods, rpc, submission, sponsor, authority, result };
}

describe("sponsored proof execution", () => {
  it.each([0, 1] as const)("prepares and submits a two-signer v%i proof exactly once", async (version) => {
    const { result, methods, rpc, authority, sponsor, submission } = await setup(version);
    expect(result.selected).toMatchObject({ route: "direct", format: version === 0 ? "F2" : "F1", totalFeeLamports: 10000n });
    const [plan, same] = await Promise.all([result.prepareNext(rpc), result.prepareNext(rpc)]);
    expect(same).toBe(plan);
    await expect(result.prepareNext({ ...rpc })).rejects.toMatchObject({ code: "RPC_VERSION_UNSUPPORTED" });
    expect(plan.signerAddresses).toEqual([sponsor.address, authority.address]);
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(2);
    const signed = await signPreparedTransaction(plan, [authority, sponsor]);
    const signature = getSignatureFromTransaction(signed);
    expect(await submitAndConfirmTransaction(plan, signed, submission)).toMatchObject({ signature, version });
    await expect(submitAndConfirmTransaction(same, signed, submission)).rejects.toMatchObject({ code: "ALREADY_SUBMITTED" });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("reconciles a timeout with the original signature and never sends again", async () => {
    const { rpc, methods, authority, sponsor, result, submission } = await setup(1);
    const plan = await result.prepareNext(rpc);
    const signed = await signPreparedTransaction(plan, [sponsor, authority]);
    methods.getSignatureStatuses.mockReturnValueOnce({ send: () => new Promise(() => {}) });
    await expect(submitAndConfirmTransaction(plan, signed, { ...submission, confirmationTimeoutMs: 40 })).rejects.toMatchObject({
      code: "CONFIRMATION_UNKNOWN",
    });
    expect(await confirmSubmittedTransaction(plan)).toMatchObject({ signature: getSignatureFromTransaction(signed) });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("rejects substitution, missing authority and extra instructions before signing", async () => {
    const { request, policy, methods, rpc, result, sponsor, authority } = await setup();
    for (const pin of [
      { sponsor: key(8) },
      { authority: key(9) },
      { authority: sponsor.address },
      { programAddress: key(10) },
      { expectedGenesisHash: key(11) },
    ]) {
      await expect(planSponsoredProofExecution(request, { ...policy, ...pin })).rejects.toThrow();
    }
    expect((await planSponsoredProofExecution({ ...request, localSigners: [sponsor.address] }, policy)).status).toBe("blocked");
    await expect(planSponsoredProofExecution({ ...request, before: [{ programAddress: key(5) }] }, policy)).rejects.toMatchObject({
      code: "INVALID_RESOURCE_CONFIG",
    });
    const plan = await result.prepareNext(rpc);
    await expect(signPreparedTransaction(plan, [sponsor])).rejects.toMatchObject({ code: "MISSING_REQUIRED_SIGNER" });
    await expect(signPreparedTransaction(plan, [authority, await generateKeyPairSigner()])).rejects.toMatchObject({ code: "UNEXPECTED_SIGNER" });
    Reflect.set(plan.messageBytes, 0, plan.messageBytes[0] ^ 1);
    await expect(signPreparedTransaction(plan, [sponsor, authority])).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("prevents wallet prompts on unsupported co-signing and blocks unsafe fees and packet sizes", async () => {
    const { request, policy, methods, sponsor, authority } = await setup(1);
    const signTransaction = vi.fn();
    const wallet = {
      address: sponsor.address,
      operation: "signTransaction" as const,
      features: { "solana:signTransaction": { supportedTransactionVersions: [1], signTransaction } },
    };
    const v1 = { ...request.v1, capabilities: capabilities(1, { wallets: ["supported"] }) };
    const unsupported = await planSponsoredProofExecution({ ...request, v1, localSigners: [authority.address], wallets: [wallet] }, policy);
    expect(unsupported.status).toBe("blocked");
    for (const override of [
      { v1: { ...request.v1, priorityFeeLamports: 11n } },
      { maxWireBytes: 500 },
      { maxTransactionFeeLamports: 9999n },
      { v1: { ...request.v1, baseFeeLamports: undefined } },
    ]) {
      expect((await planSponsoredProofExecution({ ...request, ...override }, policy)).status).toBe("blocked");
    }
    expect((await planSponsoredProofExecution(request, { ...policy, maxTotalFeeLamports: 9999n })).status).toBe("blocked");
    expect(signTransaction).not.toHaveBeenCalled();
    expect(methods.simulateTransaction).not.toHaveBeenCalled();
  });

  it("keeps the original claim bytes and enforces step quotes and the evidence window at simulation", async () => {
    const { result, rpc, methods, request, policy } = await setup(1);
    if (result.selected.route !== "direct") throw new Error("Expected a single claim");
    Reflect.set(result.selected.plan.request.instructions[0].data!, 0, 255);
    methods.simulateTransaction.mockReturnValueOnce(simulation(10001n));
    await expect(result.prepareNext(rpc)).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
    methods.simulateTransaction.mockReturnValueOnce(simulation(10000n, 200n)).mockReturnValueOnce(simulation(10000n, 200n));
    await expect(result.prepareNext(rpc)).rejects.toMatchObject({ code: "CONTEXT_MISMATCH" });
    const fresh = await planSponsoredProofExecution(request, policy);
    if (fresh.status !== "planned") throw new Error("Expected sponsored plan");
    expect((await result.prepareNext(rpc)).messageBytes).toEqual((await fresh.prepareNext(rpc)).messageBytes);
  });
});
