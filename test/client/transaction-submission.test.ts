import {
  AccountRole,
  address,
  blockhash,
  createSolanaRpcFromTransport,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getTransactionDecoder,
  type Commitment,
  type RpcTransport,
} from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  confirmSubmittedTransaction,
  prepareTransaction,
  signPreparedTransaction,
  submitAndConfirmTransaction,
  type RpcCapabilityEvidence,
  type SignedTransaction,
  type TransactionPreparationRpc,
} from "../../src/transactions.js";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/transactions/v0.json", import.meta.url), "utf8"));
const lifetime = { blockhash: blockhash(fixture.blockhash), lastValidBlockHeight: 700n };
const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const feature = { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] };
const reply = (value: unknown) => ({ send: async () => value });
const response = (value: unknown, slot = 101n) => reply({ context: { slot }, value });
const status = (confirmationStatus: Commitment | null = "confirmed", err: unknown = null, slot = 105n) => ({ slot, confirmationStatus, err });
const history = (entry: unknown, contextSlot = 110n) => response([entry], contextSlot);
const hang = () => ({ send: () => new Promise<never>(() => {}) });

async function setup(version: 0 | 1 = 0, commitment: Commitment = "confirmed") {
  const payer = await generateKeyPairSigner();
  const owner = await generateKeyPairSigner();
  const methods = {
    getGenesisHash: vi.fn(() => reply(genesis)),
    getAccountInfo: vi.fn(() => response(feature)),
    getLatestBlockhash: vi.fn(() => response(lifetime, 99n)),
    getBlockHeight: vi.fn(() => reply(700n)),
    simulateTransaction: vi.fn(() => response({ err: null, fee: 10000n, unitsConsumed: 50000n, loadedAccountsDataSize: 64000 })),
    sendTransaction: vi.fn((wire: string, _config: unknown) => reply(getSignatureFromTransaction(getTransactionDecoder().decode(Buffer.from(wire, "base64"))))),
    getSignatureStatuses: vi.fn(() => history(status())),
    getTransaction: vi.fn(),
  };
  const rpc = methods as unknown as TransactionPreparationRpc;
  const rpcEvidence: RpcCapabilityEvidence = { rpc, genesisHash: genesis, version, operations: { submit: true, confirm: true } };
  const instructions = [
    {
      programAddress: address(fixture.program),
      accounts: [{ address: owner.address, role: AccountRole.READONLY_SIGNER }],
      data: new Uint8Array(version === 1 ? 1500 : 12),
    },
  ];
  const request = { feePayer: payer.address, instructions, commitment, ...(version === 1 ? { version } : {}) };
  const plan = await prepareTransaction(rpc, request, { expectedGenesisHash: genesis });
  const signed = await signPreparedTransaction(plan, [owner, payer]);
  const signature = getSignatureFromTransaction(signed);
  const options = { rpcEvidence, pollIntervalMs: 1, confirmationTimeoutMs: 1000 };
  return { methods, rpc, plan, signed, signature, options };
}

describe("version-aware submission and confirmation", () => {
  it.each([0, 1] as const)("sends v%i unchanged, then tracks the payer through the requested commitment", async (version) => {
    const { methods, plan, signed, signature, options } = await setup(version, "finalized");
    const wire = getBase64EncodedWireTransaction(signed);
    methods.getSignatureStatuses
      .mockReturnValueOnce(history(null, 102n))
      .mockReturnValueOnce(history(status("processed")))
      .mockReturnValueOnce(history(status("confirmed")))
      .mockReturnValueOnce(history(status("finalized")));
    const receipt = await submitAndConfirmTransaction(plan, signed, options);
    expect(receipt).toEqual({ version, signature, slot: 105n, commitment: "finalized" });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
    expect(methods.sendTransaction).toHaveBeenCalledWith(wire, {
      encoding: "base64",
      maxRetries: 0n,
      minContextSlot: 101n,
      skipPreflight: false,
      preflightCommitment: "finalized",
    });
    expect(methods.getSignatureStatuses).toHaveBeenCalledTimes(4);
    expect(methods.getSignatureStatuses).toHaveBeenCalledWith([signature], { searchTransactionHistory: true });
    expect(methods.getLatestBlockhash).toHaveBeenCalledTimes(1);
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(2);
    expect(methods.getTransaction).not.toHaveBeenCalled();
    expect(Buffer.from(wire, "base64").length > 1232).toBe(version === 1);
  });

  it("sends only an isolated snapshot when caller buffers change during verification", async () => {
    const { methods, plan, signed, options } = await setup(1);
    const wire = getBase64EncodedWireTransaction(signed);
    const pending = submitAndConfirmTransaction(plan, signed, options);
    Reflect.set(signed.messageBytes, 0, 0);
    signed.signatures[plan.feePayer]!.fill(0);
    await pending;
    expect(methods.sendTransaction.mock.calls[0][0]).toBe(wire);
  });

  it("rejects changed message bytes, lifetime, signer order and invalid signatures before sending", async () => {
    const { methods, plan, signed, options } = await setup();
    const copy = (fields: object) => submitAndConfirmTransaction(plan, { ...signed, ...fields } as SignedTransaction, options);
    await expect(copy({ messageBytes: new Uint8Array(8) })).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    await expect(copy({ lifetimeConstraint: { ...lifetime, lastValidBlockHeight: 701n } })).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    await expect(copy({ signatures: Object.fromEntries(Object.entries(signed.signatures).reverse()) })).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    for (const signature of [null, new Uint8Array(64), signed.signatures[plan.feePayer]])
      await expect(copy({ signatures: { ...signed.signatures, [plan.signerAddresses[1]]: signature } })).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    await expect(submitAndConfirmTransaction({ ...plan }, signed, options)).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("rejects unqualified endpoints, mismatched evidence, inactive v1 and a changed cluster", async () => {
    const { methods, plan, signed, options } = await setup(1);
    const submit = (extra: Partial<RpcCapabilityEvidence>) =>
      submitAndConfirmTransaction(plan, signed, { ...options, rpcEvidence: { ...options.rpcEvidence, ...extra } });
    for (const fields of [
      { operations: { submit: true } },
      { operations: { submit: false, confirm: true } },
      { version: 0 as const },
      { genesisHash: fixture.blockhash },
      { rpc: { ...options.rpcEvidence.rpc } },
    ])
      await expect(submit(fields)).rejects.toMatchObject({ code: "RPC_VERSION_UNSUPPORTED" });
    await expect(submit({ maxWireBytes: 1232 })).rejects.toMatchObject({ code: "TRANSACTION_TOO_LARGE" });
    methods.getAccountInfo.mockReturnValueOnce(response(null));
    await expect(submit({})).rejects.toMatchObject({ code: "CLUSTER_VERSION_UNSUPPORTED" });
    methods.getGenesisHash.mockReturnValueOnce(reply(fixture.blockhash));
    await expect(submit({})).rejects.toMatchObject({ code: "CLUSTER_MISMATCH" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });

  it("blocks expired, cancelled and invalid requests before the first send", async () => {
    const { methods, plan, signed, options } = await setup();
    const signal = AbortSignal.abort(new Error("cancelled"));
    await expect(submitAndConfirmTransaction(plan, signed, { ...options, abortSignal: signal })).rejects.toThrow("cancelled");
    await expect(submitAndConfirmTransaction(plan, signed, { ...options, pollIntervalMs: 0 })).rejects.toThrow(RangeError);
    methods.getBlockHeight.mockReturnValue(reply(701n));
    await expect(submitAndConfirmTransaction(plan, signed, options)).rejects.toMatchObject({ code: "BLOCKHASH_EXPIRED" });
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(methods.getSignatureStatuses).not.toHaveBeenCalled();
  });

  it("reserves a plan once under concurrent calls", async () => {
    const { methods, plan, signed, signature, options } = await setup();
    const submit = () => submitAndConfirmTransaction(plan, signed, options);
    const results = await Promise.allSettled([submit(), submit()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "ALREADY_SUBMITTED", details: { signature } } });
    await expect(submit()).rejects.toMatchObject({ code: "ALREADY_SUBMITTED" });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it.each(["lost", "mismatched", "timeout"])("reconciles a %s reply against the local signature without resending", async (mode) => {
    const { methods, plan, signed, signature, options } = await setup(1);
    methods.sendTransaction.mockReturnValueOnce(
      mode === "timeout"
        ? hang()
        : mode === "lost"
          ? {
              send: async () => {
                throw new TypeError("socket closed");
              },
            }
          : reply("1".repeat(64)),
    );
    const receipt = await submitAndConfirmTransaction(plan, signed, { ...options, sendTimeoutMs: mode === "timeout" ? 50 : 1000 });
    expect(receipt.signature).toBe(signature);
    expect(methods.getSignatureStatuses).toHaveBeenCalledWith([signature], { searchTransactionHistory: true });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("distinguishes on-chain failure from RPC acceptance and preserves the program error", async () => {
    const { methods, plan, signed, signature, options } = await setup();
    const err = { InstructionError: [0, { Custom: 6000n }] };
    methods.getSignatureStatuses.mockReturnValue(history(status("confirmed", err)));
    await expect(submitAndConfirmTransaction(plan, signed, options)).rejects.toMatchObject({
      code: "TRANSACTION_FAILED",
      details: { signature, slot: 105n },
      cause: err,
    });
  });

  it.each([0, 1] as const)("does not require the v%i confirmed bank to have reached the status slot", async (version) => {
    const { methods, plan, signed, options } = await setup(version);
    methods.getBlockHeight.mockClear();
    methods.getSignatureStatuses.mockReturnValueOnce(history(null, 110n)).mockReturnValueOnce(history(status(), 111n));
    await expect(submitAndConfirmTransaction(plan, signed, options)).resolves.toMatchObject({ commitment: "confirmed" });
    expect(methods.getBlockHeight).toHaveBeenCalledTimes(2);
    expect(methods.getBlockHeight).toHaveBeenLastCalledWith({ commitment: "confirmed", minContextSlot: plan.verificationSlot });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("checks history again after expiry without refreshing the blockhash", async () => {
    const { methods, plan, signed, options, signature } = await setup();
    methods.getBlockHeight.mockReturnValueOnce(reply(700n)).mockReturnValue(reply(701n));
    methods.getSignatureStatuses.mockReturnValue(history(null));
    await expect(submitAndConfirmTransaction(plan, signed, options)).rejects.toMatchObject({ code: "BLOCKHASH_EXPIRED", details: { signature, actual: 701n } });
    expect(methods.getSignatureStatuses).toHaveBeenCalledTimes(2);
    expect(methods.getLatestBlockhash).toHaveBeenCalledTimes(1);
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("continues to finality if inclusion races blockhash expiry", async () => {
    const { methods, plan, signed, options } = await setup(0, "finalized");
    methods.getBlockHeight.mockReturnValueOnce(reply(700n)).mockReturnValue(reply(701n));
    methods.getSignatureStatuses
      .mockReturnValueOnce(history(null))
      .mockReturnValueOnce(history(status("processed")))
      .mockReturnValueOnce(history(null))
      .mockReturnValueOnce(history(status("finalized")));
    await expect(submitAndConfirmTransaction(plan, signed, options)).resolves.toMatchObject({ commitment: "finalized" });
  });

  it.each([
    history(null, 99n),
    history(status("confirmed", null, 111n)),
    response([]),
    history({ ...status(), err: undefined }),
    history({ ...status(), status: { Err: "BlockhashNotFound" } }),
    history({ ...status(), confirmationStatus: "bad" }),
  ])("never confirms stale or malformed status data (%#)", async (response) => {
    const { methods, plan, signed, options, signature } = await setup();
    methods.getSignatureStatuses.mockReturnValue(response);
    await expect(submitAndConfirmTransaction(plan, signed, options)).rejects.toMatchObject({ code: "CONFIRMATION_UNKNOWN", details: { signature } });
  });

  it("bounds a stalled status call and allows read-only recovery on the same plan", async () => {
    const { methods, plan, signed, signature, options } = await setup();
    methods.getSignatureStatuses.mockReturnValueOnce(hang());
    await expect(submitAndConfirmTransaction(plan, signed, { ...options, confirmationTimeoutMs: 30 })).rejects.toMatchObject({
      code: "CONFIRMATION_UNKNOWN",
      details: { signature },
    });
    await expect(confirmSubmittedTransaction(plan)).resolves.toMatchObject({ signature, slot: 105n });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("keeps the signature available after cancellation during send", async () => {
    const { methods, plan, signed, signature, options } = await setup();
    const controller = new AbortController();
    methods.sendTransaction.mockReturnValueOnce({
      send: async () => {
        controller.abort();
        return signature;
      },
    });
    await expect(submitAndConfirmTransaction(plan, signed, { ...options, abortSignal: controller.signal })).rejects.toMatchObject({
      code: "CONFIRMATION_UNKNOWN",
      details: { signature },
    });
    expect(methods.getSignatureStatuses).not.toHaveBeenCalled();
    await expect(confirmSubmittedTransaction(plan)).resolves.toMatchObject({ signature });
    expect(methods.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it.each([
    [-32002, "SUBMISSION_REJECTED"],
    [-32015, "RPC_VERSION_UNSUPPORTED"],
  ] as const)("preserves Kit RPC rejection %i", async (code, expected) => {
    const { methods, plan, signed, options } = await setup();
    const transport = async ({ payload }: Parameters<RpcTransport>[0]) => ({
      jsonrpc: "2.0",
      id: (payload as { id: string }).id,
      error: { code, message: "rejected", data: { err: "BlockhashNotFound", logs: [] } },
    });
    const kit = createSolanaRpcFromTransport(transport as RpcTransport);
    methods.sendTransaction.mockImplementationOnce(() => kit.sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: "base64" }));
    await expect(submitAndConfirmTransaction(plan, signed, options)).rejects.toMatchObject({ code: expected });
    expect(methods.getSignatureStatuses).not.toHaveBeenCalled();
  });
});
