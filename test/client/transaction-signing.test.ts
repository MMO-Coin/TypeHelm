import {
  AccountRole,
  address,
  blockhash,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  verifySignature,
  type Address,
  type TransactionModifyingSigner,
  type TransactionPartialSigner,
  type TransactionSigner,
} from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { prepareTransaction, signPreparedTransaction, type TransactionPreparationRpc, type WalletRequirement } from "../../src/transactions.js";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/transactions/v0.json", import.meta.url), "utf8"));
const lifetime = { blockhash: blockhash(fixture.blockhash), lastValidBlockHeight: 700n };
const options = { expectedGenesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" };
const programAddress = address(fixture.program);
const feature = { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] };
const reply = <T>(value: T) => ({ send: async () => value });
const response = (value: unknown, slot: bigint) => reply({ context: { slot }, value });

function provider(priority = 0n, unitsConsumed = 100000n) {
  const simulations: Buffer[] = [];
  const methods = {
    getGenesisHash: vi.fn(() => reply(options.expectedGenesisHash)),
    getBlockHeight: vi.fn(() => reply(699n)),
    getLatestBlockhash: vi.fn(() => response(lifetime, 100n)),
    getAccountInfo: vi.fn(() => response(feature, 100n)),
    simulateTransaction: vi.fn((wire: string, _config: unknown) => {
      const bytes = Buffer.from(wire, "base64");
      const tx = getTransactionDecoder().decode(bytes);
      expect(Object.values(tx.signatures).every((s) => s === null)).toBe(true);
      simulations.push(bytes);
      const fee = BigInt(Object.keys(tx.signatures).length) * 5000n + (simulations.length === 2 ? priority : 0n);
      return response({ err: null, unitsConsumed, fee, loadedAccountsDataSize: 65536 }, 100n + BigInt(simulations.length));
    }),
    sendTransaction: vi.fn(),
    getSignatureStatuses: vi.fn(),
  };
  return { rpc: methods as unknown as TransactionPreparationRpc, methods, simulations };
}

function wallet(address: Address, versions = [0, 1], partialSigning = true): WalletRequirement & { address: Address } {
  return {
    address,
    features: { "solana:signTransaction": { supportedTransactionVersions: versions, signTransaction: vi.fn() } },
    operation: "signTransaction",
    partialSigning,
  };
}

async function single() {
  const payer = await generateKeyPairSigner();
  const endpoint = provider();
  const plan = await prepareTransaction(endpoint.rpc, { version: 1, feePayer: payer.address, instructions: [{ programAddress }] }, options);
  const signer = { address: payer.address, signTransactions: vi.fn(payer.signTransactions) };
  return { ...endpoint, plan, signer, payer, wallets: [wallet(payer.address)] };
}

describe("prepared transactions", () => {
  it.each([0, 1] as const)("signs only the v%i final simulation, in compiled order, with a separate payer", async (version) => {
    const payer = await generateKeyPairSigner();
    const owner = await generateKeyPairSigner();
    const { rpc, methods, simulations } = provider(11n);
    const data = new Uint8Array(version === 0 ? 16 : 1400).fill(7);
    const accounts = [
      { address: owner.address, role: AccountRole.READONLY_SIGNER, signer: owner },
      { address: owner.address, role: AccountRole.WRITABLE },
    ];
    const request = {
      feePayer: payer,
      instructions: [{ programAddress, accounts, data }],
      maxTransactionFeeLamports: 10011n,
      ...(version === 1 ? { version, priorityFeeLamports: 11n } : { microLamportsPerCU: 100n }),
    };
    const pending = prepareTransaction(rpc, request, options);
    data.fill(0);
    accounts[0].address = payer.address;
    request.maxTransactionFeeLamports = 0n;
    const plan = await pending;
    expect(plan).toMatchObject({
      version,
      genesisHash: options.expectedGenesisHash,
      feePayer: payer.address,
      signerAddresses: [payer.address, owner.address],
      ...lifetime,
      verificationSlot: 102n,
      commitment: "confirmed",
      transactionFeeLamports: 10011n,
      resources: { version, computeUnitLimit: 110000, priorityFeeLamports: 11n },
      size: { version, signatureCount: 2, wireBytes: simulations[1].length },
    });
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.signerAddresses)).toBe(true);
    expect(Object.isFrozen(plan.resources)).toBe(true);
    expect(methods.getLatestBlockhash).toHaveBeenCalledTimes(1);
    expect(methods.simulateTransaction.mock.calls[0][1]).toMatchObject({ minContextSlot: 100n });
    expect(simulations).toHaveLength(2);
    expect(simulations[0]).not.toEqual(simulations[1]);
    expect(Buffer.from(plan.messageBytes)).toEqual(Buffer.from(getTransactionDecoder().decode(simulations[1]).messageBytes));
    const signed = await signPreparedTransaction(plan, [owner, payer]);
    const wire = getTransactionEncoder().encode(signed);
    expect(wire.length).toBe(plan.size.wireBytes);
    expect(wire[0]).toBe(version === 0 ? 2 : 0x81);
    const tx = getTransactionDecoder().decode(wire);
    expect(tx.messageBytes).toEqual(plan.messageBytes);
    expect(Object.keys(tx.signatures)).toEqual(plan.signerAddresses);
    for (const signer of [payer, owner]) expect(await verifySignature(signer.keyPair.publicKey, tx.signatures[signer.address]!, plan.messageBytes)).toBe(true);
    expect(getSignatureFromTransaction(signed)).toBe(getBase58Decoder().decode(tx.signatures[payer.address]!));
    expect(methods.getBlockHeight).toHaveBeenCalledWith({ commitment: "confirmed", minContextSlot: 102n });
    expect(methods.getLatestBlockhash).toHaveBeenCalledTimes(1);
    expect(methods.simulateTransaction).toHaveBeenCalledTimes(2);
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(methods.getSignatureStatuses).not.toHaveBeenCalled();
  });

  it("keeps the frozen batch message and supplied lifetime intact without a wallet prompt", async () => {
    const { rpc, methods, simulations } = provider(0n, 395000n);
    const compiled = getCompiledTransactionMessageDecoder().decode(Buffer.from(fixture.batch.messageBase64, "base64"));
    const { instructions } = decompileTransactionMessage(compiled);
    const signTransactions = vi.fn();
    const plan = await prepareTransaction(rpc, { feePayer: { address: address(fixture.payer), signTransactions }, instructions }, { ...options, lifetime });
    expect(plan.version).toBe(0);
    expect(Buffer.from(plan.messageBytes).toString("base64")).toBe(fixture.batch.messageBase64);
    expect(plan.size.wireBytes).toBe(436);
    expect(simulations[0]).toEqual(simulations[1]);
    expect(methods.getLatestBlockhash).not.toHaveBeenCalled();
    expect(signTransactions).not.toHaveBeenCalled();
  });

  it("binds the v0 lookup indices to the original snapshot and signs the payer only once", async () => {
    const payer = await generateKeyPairSigner();
    const { rpc, methods, simulations } = provider();
    const table = address(fixture.payer);
    const keys = [address(fixture.pda), address(fixture.extra)];
    const accounts = [
      { address: payer.address, role: AccountRole.READONLY_SIGNER },
      { address: keys[0], role: AccountRole.WRITABLE },
      { address: keys[1], role: AccountRole.READONLY },
    ];
    const request = {
      feePayer: payer,
      instructions: [{ programAddress, accounts }],
      lookupTables: [table],
      lookupSnapshot: { slot: 97n, tables: [{ address: table, keys }] },
    };
    const pending = prepareTransaction(rpc, request, options);
    keys.reverse();
    request.lookupTables.length = 0;
    const plan = await pending;
    expect(methods.getLatestBlockhash).toHaveBeenCalledWith({ commitment: "confirmed", minContextSlot: 97n });
    expect(plan.signerAddresses).toEqual([payer.address]);
    const signed = await signPreparedTransaction(plan, [payer]);
    const compiled = getCompiledTransactionMessageDecoder().decode(signed.messageBytes);
    expect(compiled).toMatchObject({ version: 0, addressTableLookups: [{ lookupTableAddress: table, writableIndexes: [0], readonlyIndexes: [1] }] });
    expect(Buffer.from(signed.messageBytes)).toEqual(Buffer.from(getTransactionDecoder().decode(simulations[1]).messageBytes));
    expect(await verifySignature(payer.keyPair.publicKey, signed.signatures[payer.address]!, plan.messageBytes)).toBe(true);
  });

  it("refuses stale lifetime context and fee overruns before producing a plan", async () => {
    const { rpc, methods } = provider();
    const request = { feePayer: address(fixture.owner), instructions: [{ programAddress }] };
    await expect(prepareTransaction(rpc, request, { ...options, minContextSlot: 101n })).rejects.toMatchObject({ code: "INVALID_TRANSACTION_LIFETIME" });
    expect(methods.simulateTransaction).not.toHaveBeenCalled();
    await expect(prepareTransaction(rpc, { ...request, maxTransactionFeeLamports: 4999n }, options)).rejects.toMatchObject({ code: "FEE_CAP_EXCEEDED" });
  });

  it("rejects replaced plans, edited bytes and a changed network before requesting signatures", async () => {
    const { plan, signer, wallets, methods } = await single();
    await expect(signPreparedTransaction({ ...plan, transactionFeeLamports: 0n }, [signer], { wallets })).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    methods.getGenesisHash.mockReturnValue(reply(fixture.blockhash as string));
    await expect(signPreparedTransaction(plan, [signer], { wallets })).rejects.toMatchObject({ code: "CLUSTER_MISMATCH" });
    Reflect.set(plan.messageBytes, 0, 0x80);
    await expect(signPreparedTransaction(plan, [signer], { wallets })).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    expect(signer.signTransactions).not.toHaveBeenCalled();
  });

  it("checks the whole signer set and each wallet's version, partial signing and byte cap before prompting", async () => {
    const { rpc } = provider();
    const owner = await generateKeyPairSigner();
    const payer = await generateKeyPairSigner();
    const plan = await prepareTransaction(
      rpc,
      { version: 1, feePayer: payer.address, instructions: [{ programAddress, accounts: [{ address: owner.address, role: AccountRole.READONLY_SIGNER }] }] },
      options,
    );
    const a = { address: payer.address, signTransactions: vi.fn(payer.signTransactions) };
    const b = { address: owner.address, signTransactions: vi.fn(owner.signTransactions) };
    const wallets = [wallet(b.address), wallet(a.address)];
    await expect(signPreparedTransaction(plan, [a], { wallets })).rejects.toMatchObject({ code: "MISSING_REQUIRED_SIGNER" });
    await expect(signPreparedTransaction(plan, [a, b, a], { wallets })).rejects.toMatchObject({ code: "UNEXPECTED_SIGNER" });
    await expect(signPreparedTransaction(plan, [a, b, await generateKeyPairSigner()], { wallets })).rejects.toMatchObject({ code: "UNEXPECTED_SIGNER" });
    for (const other of [wallet(b.address, [0]), wallet(b.address, [1], false), { ...wallet(b.address), operation: "signAndSendTransaction" as const }])
      await expect(signPreparedTransaction(plan, [a, b], { wallets: [wallet(a.address), other] })).rejects.toMatchObject({
        code: "WALLET_VERSION_UNSUPPORTED",
      });
    await expect(signPreparedTransaction(plan, [a, b], { wallets: [wallet(a.address)] })).rejects.toMatchObject({ code: "WALLET_VERSION_UNSUPPORTED" });
    await expect(signPreparedTransaction(plan, [a, b], { wallets: [wallet(a.address), { ...wallet(b.address), maxWireBytes: 1 }] })).rejects.toMatchObject({
      code: "TRANSACTION_TOO_LARGE",
    });
    expect(a.signTransactions).not.toHaveBeenCalled();
    expect(b.signTransactions).not.toHaveBeenCalled();
    await signPreparedTransaction(plan, [b, a], { wallets });
    for (const signer of [a, b]) {
      expect(signer.signTransactions).toHaveBeenCalledTimes(1);
      const [[tx]] = signer.signTransactions.mock.calls[0];
      expect(Object.values(tx.signatures)).toEqual([null, null]);
    }
  });

  it("never invokes a sending-only signer", async () => {
    const { plan, signer, wallets } = await single();
    const sending = { address: signer.address, signAndSendTransactions: vi.fn() };
    await expect(signPreparedTransaction(plan, [sending], { wallets })).rejects.toMatchObject({ code: "WALLET_VERSION_UNSUPPORTED" });
    expect(sending.signAndSendTransactions).not.toHaveBeenCalled();
  });

  it("checks expiry before and after signing and accepts the last valid height", async () => {
    const { plan, signer, methods, wallets } = await single();
    methods.getBlockHeight.mockReturnValue(reply(701n));
    await expect(signPreparedTransaction(plan, [signer], { wallets })).rejects.toMatchObject({ code: "BLOCKHASH_EXPIRED" });
    expect(signer.signTransactions).not.toHaveBeenCalled();
    methods.getBlockHeight.mockReturnValueOnce(reply(700n));
    await expect(signPreparedTransaction(plan, [signer], { wallets })).rejects.toMatchObject({ code: "BLOCKHASH_EXPIRED" });
    expect(signer.signTransactions).toHaveBeenCalledTimes(1);
    methods.getBlockHeight.mockReturnValue(reply(700n));
    const signed = await signPreparedTransaction(plan, [signer], { wallets });
    expect(signed.lifetimeConstraint).toEqual(lifetime);
  });

  it("verifies signatures and rejects missing, extra, malformed and wrong-key responses", async () => {
    const { plan, signer, wallets } = await single();
    const other = await generateKeyPairSigner();
    const wrong = await other.signMessages([{ content: Uint8Array.from(plan.messageBytes), signatures: {} }]);
    for (const result of [
      [],
      [{}],
      [{ [signer.address]: new Uint8Array(63) }],
      [{ [signer.address]: new Uint8Array(64) }],
      [{ [signer.address]: wrong[0][other.address] }],
      [{ [signer.address]: new Uint8Array(64), [other.address]: new Uint8Array(64) }],
    ]) {
      const bad = { address: signer.address, signTransactions: async () => result } as TransactionSigner;
      await expect(signPreparedTransaction(plan, [bad], { wallets })).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    }
  });

  it("isolates wallet writes, checks message and lifetime and detaches accepted signature buffers", async () => {
    const { plan, signer, payer, wallets } = await single();
    const corrupt: TransactionPartialSigner = {
      address: signer.address,
      signTransactions: async (txs) => {
        const signatures = await payer.signTransactions(txs);
        Reflect.set(txs[0].messageBytes, 0, 0);
        return signatures;
      },
    };
    await expect(signPreparedTransaction(plan, [corrupt], { wallets })).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    const adapter: TransactionModifyingSigner = { address: signer.address, modifyAndSignTransactions: vi.fn() };
    const modify = vi.mocked(adapter.modifyAndSignTransactions);
    modify.mockImplementationOnce(async ([tx]) => [{ ...tx, lifetimeConstraint: { ...lifetime, lastValidBlockHeight: 800n } }] as never);
    await expect(signPreparedTransaction(plan, [adapter], { wallets })).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    modify.mockImplementationOnce(async ([tx]) => [{ ...tx, messageBytes: new Uint8Array(8) }] as never);
    await expect(signPreparedTransaction(plan, [adapter], { wallets })).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    let returned: Uint8Array;
    modify.mockImplementationOnce(async ([tx]) => {
      const [signed] = await payer.signMessages([{ content: Uint8Array.from(tx.messageBytes), signatures: {} }]);
      returned = Uint8Array.from(signed[payer.address]);
      return [{ ...tx, signatures: { [payer.address]: returned } }] as never;
    });
    const signed = await signPreparedTransaction(plan, [adapter], { wallets });
    returned!.fill(0);
    expect(await verifySignature(payer.keyPair.publicKey, signed.signatures[payer.address]!, plan.messageBytes)).toBe(true);
  });

  it("honors cancellation during a wallet prompt and never submits", async () => {
    const { plan, signer, payer, wallets, methods } = await single();
    const controller = new AbortController();
    signer.signTransactions.mockImplementationOnce(async (txs, config) => {
      expect(config?.abortSignal).toBe(controller.signal);
      controller.abort(new Error("cancelled"));
      return payer.signTransactions(txs);
    });
    await expect(signPreparedTransaction(plan, [signer], { wallets, abortSignal: controller.signal })).rejects.toThrow("cancelled");
    expect(methods.sendTransaction).not.toHaveBeenCalled();
  });
});
