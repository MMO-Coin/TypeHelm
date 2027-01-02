import { generateKeyPairSigner, getTransactionDecoder, getTransactionEncoder, signBytes } from "@solana/kit";
import { expect, it } from "vitest";
import { executeWalletTransaction as execute } from "../../src/execution/wallet/adapter.js";
import { selectWalletVersion } from "../../src/execution/wallet/capabilities.js";
import { key } from "../proof-f2.js";
import { transactionExample } from "../transaction-execution.js";
import { createOperationJournal } from "../../src/execution/deduplication.js";
import { signPacket, walletFixture } from "../wallet.js";

it("requires affirmative v0 fallback policy before construction and never borrows send support", async () => {
  const { payer } = await transactionExample();
  const { requirement, feature } = walletFixture(payer, [0]);
  expect(selectWalletVersion([requirement])).toBe(0);
  expect(() => selectWalletVersion([requirement], { version: 1 })).toThrow(/unsupported/);
  expect(selectWalletVersion([requirement], { version: 1, allowV0Fallback: true })).toBe(0);
  feature.supportedTransactionVersions = undefined;
  expect(() => selectWalletVersion([requirement], { version: 1, allowV0Fallback: true })).toThrow(/unknown/);
  feature.supportedTransactionVersions = [1];
  expect(selectWalletVersion([requirement], { version: 1 })).toBe(1);
  expect(() => selectWalletVersion([requirement])).toThrow(/unsupported/);
  expect(() => selectWalletVersion([{ ...requirement, operation: "signAndSendTransaction" }], { version: 1 })).toThrow(/unsupported/);
});

it("leaves an unsupported route unbound and accepts a separately qualified v0 request", async () => {
  const { payer, options, methods } = await transactionExample(1);
  const f = walletFixture(payer, [0]);
  await expect(execute(options, f.ui)).rejects.toMatchObject({ code: "WALLET_VERSION_UNSUPPORTED" });
  expect(methods.simulateTransaction).not.toHaveBeenCalled();
  const journal = await createOperationJournal(options.store, options.operation);
  expect(await journal.lookup()).toBeNull();
  const backup = await transactionExample(0);
  const fallback = {
    ...options,
    rpc: backup.options.rpc,
    submission: backup.options.submission,
    request: { feePayer: payer.address, instructions: options.request.instructions },
  };
  expect((await execute(fallback, f.ui)).status).toBe("completed");
  expect(f.approve.mock.calls[0][0].transaction.version).toBe(0);
});

it("requires fresh review after a session interruption and ignores a late signature", async () => {
  const { payer, options, methods } = await transactionExample();
  const f = walletFixture(payer);
  let late!: () => void;
  f.signTransaction.mockImplementationOnce(async ({ transaction }) => {
    const signedTransaction = await signPacket(payer, transaction);
    await new Promise<void>((resolve) => {
      late = resolve;
      f.invalidate();
    });
    return [{ signedTransaction }];
  });
  await expect(execute(options, f.ui)).rejects.toMatchObject({ code: "WALLET_CHANGED" });
  const first = f.approve.mock.calls[0][0];
  late();
  expect(methods.sendTransaction).not.toHaveBeenCalled();
  const resumed = await execute(options, f.ui, first.executionId);
  expect(resumed.status).toBe("completed");
  expect(f.approve).toHaveBeenCalledTimes(2);
  expect(f.approve.mock.calls[1][0]).not.toBe(first);
  expect(f.signTransaction).toHaveBeenCalledTimes(2);
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
});

it.each([0, 1] as const)("reviews v%i after simulation and signs only the approved packet", async (version) => {
  const { options, methods, payer } = await transactionExample(version);
  const f = walletFixture(payer, [version]);
  const amount = { mint: key(6), amount: 99n };
  const effects = { tokenAmounts: [amount], expectedBalanceChanges: [{ ...amount, account: options.operation.beneficiary }], minimumOutput: amount };
  const pending = execute(options, { ...f.ui, effects });
  amount.amount = 999n;
  const result = await pending;
  expect(result.status).toBe("completed");
  expect(methods.simulateTransaction).toHaveBeenCalledTimes(2);
  expect(methods.simulateTransaction.mock.invocationCallOrder[1]).toBeLessThan(f.approve.mock.invocationCallOrder[0]);
  expect(f.approve).toHaveBeenCalledBefore(f.signTransaction);
  const [review] = f.approve.mock.calls[0];
  expect(review).toMatchObject({
    chain: f.ui.chain,
    beneficiary: options.operation.beneficiary,
    authority: payer.address,
    transaction: { version, genesisHash: options.operation.genesisHash, feePayer: payer.address, signerAddresses: [payer.address], lastValidBlockHeight: 700n },
    tokenAmounts: [{ amount: 99n }],
    expectedBalanceChanges: [{ amount: 99n }],
    minimumOutput: { amount: 99n },
    networkFeeLamports: 5000n,
    fees: { baseLamports: 5000n, priorityLamports: 0n, rentLamports: 0n, tipLamports: 0n },
    remaining: { networkFeeLamports: 1000n, priorityFeeLamports: 500n, rentLamports: 0n, tipLamports: 0n, transactions: 0 },
  });
  expect(review.programAddresses).toContain(options.operation.programAddress);
  expect(review.accounts).toContainEqual({ address: payer.address, signer: true, writable: true });
  const [input] = f.signTransaction.mock.calls[0];
  expect(input.account).toBe(f.account);
  expect(input.chain).toBe(review.chain);
  expect(getTransactionDecoder().decode(input.transaction).messageBytes).toEqual(review.transaction.messageBytes);
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
  expect(f.signAndSendTransaction).not.toHaveBeenCalled();
  expect(f.listeners.size).toBe(0);
  expect((await execute(options, f.ui, result.executionId)).status).toBe("completed");
  expect(f.signTransaction).toHaveBeenCalledOnce();
});

it("resolves writable v0 lookup accounts from the pinned snapshot", async () => {
  const { options, payer, control } = await transactionExample();
  const f = walletFixture(payer);
  const table = key(14);
  const keys = [options.operation.beneficiary, key(45)];
  control.loaded = { writable: [keys[0]], readonly: [keys[1]] };
  const ix = options.request.instructions[0];
  const instructions = [{ ...ix, accounts: [...ix.accounts!, { address: keys[1], role: 0 as const }] }];
  const request = { feePayer: payer.address, instructions, lookupTables: [table], lookupSnapshot: { slot: 90n, tables: [{ address: table, keys }] } };
  expect((await execute({ ...options, request }, f.ui)).status).toBe("completed");
  const [review] = f.approve.mock.calls[0];
  expect(review.transaction.size.lookupBytes).toBeGreaterThan(0);
  expect(review.accounts).toContainEqual({ address: keys[0], writable: true, signer: false });
  expect(review.accounts).toContainEqual({ address: keys[1], writable: false, signer: false });
});

it.each(["disconnected", "wrong account", "wrong key", "chain", "genesis", "account feature", "v0 only", "unknown", "size", "duplicate"] as const)(
  "stops before approval for %s",
  async (issue) => {
    const { options, methods, payer } = await transactionExample(1);
    const f = walletFixture(payer);
    const w = { ...f.wallet };
    if (issue === "disconnected") w.current = () => null;
    if (issue === "wrong account") f.account.address = key(5);
    if (issue === "wrong key") f.account.publicKey[0] ^= 1;
    if (issue === "chain") w.current = () => ({ ...f.connection, chain: "solana:devnet" });
    if (issue === "genesis") w.current = () => ({ ...f.connection, genesisHash: key(15) });
    if (issue === "account feature") f.account.features = [];
    if (issue === "v0 only") f.feature.supportedTransactionVersions = [0];
    if (issue === "unknown") f.feature.supportedTransactionVersions = undefined;
    if (issue === "size") w.maxWireBytes = 10;
    await expect(execute(options, { ...f.ui, wallets: issue === "duplicate" ? [w, w] : [w] })).rejects.toThrow();
    expect(f.approve).not.toHaveBeenCalled();
    expect(f.signTransaction).not.toHaveBeenCalled();
    expect(f.signAndSendTransaction).not.toHaveBeenCalled();
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
  },
);

it.each(["review", "provider", "modified", "wrong signature", "unsigned", "trailing", "extra response"] as const)(
  "rejects %s without submission",
  async (issue) => {
    const { options, payer, methods } = await transactionExample(1);
    const f = walletFixture(payer);
    if (issue === "review") f.approve.mockResolvedValue(false);
    f.signTransaction.mockImplementation(async ({ transaction }) => {
      if (issue === "provider") throw new Error("User declined");
      if (issue === "unsigned") return [{ signedTransaction: Uint8Array.from(transaction) }];
      const tx = getTransactionDecoder().decode(transaction);
      const messageBytes = tx.messageBytes;
      if (issue === "modified") (messageBytes as unknown as Uint8Array)[messageBytes.length - 1] ^= 1;
      const signer = issue === "wrong signature" ? await generateKeyPairSigner() : payer;
      const sig = await signBytes(signer.keyPair.privateKey, messageBytes);
      const signedTransaction = Uint8Array.from(getTransactionEncoder().encode({ messageBytes, signatures: { [payer.address]: sig } }));
      if (issue === "extra response") return [{ signedTransaction }, { signedTransaction }];
      return [{ signedTransaction: issue === "trailing" ? Uint8Array.from([...signedTransaction, 0]) : signedTransaction }];
    });
    const result = execute(options, f.ui);
    if (issue === "modified") await expect(result).rejects.toMatchObject({ code: "MESSAGE_CHANGED" });
    else if (issue === "provider") await expect(result).rejects.toThrow("User declined");
    else await expect(result).rejects.toMatchObject({ code: issue === "review" ? "WALLET_REJECTED" : "INVALID_SIGNATURE" });
    expect(f.signTransaction).toHaveBeenCalledTimes(issue === "review" ? 0 : 1);
    expect(methods.sendTransaction).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
  },
);

it.each(["account", "network", "disconnect", "abort", "after signing"] as const)("invalidates outstanding consent on %s", async (issue) => {
  const { options, payer, methods } = await transactionExample();
  const f = walletFixture(payer);
  const controller = new AbortController();
  if (issue === "account")
    f.approve.mockImplementation(async () => {
      f.account.address = key(5);
      return true;
    });
  if (issue === "network")
    f.approve.mockImplementation(async () => {
      f.invalidate();
      return true;
    });
  if (issue === "disconnect" || issue === "abort")
    f.signTransaction.mockImplementation(() => {
      if (issue === "abort") controller.abort();
      else f.invalidate();
      return new Promise(() => {});
    });
  if (issue === "after signing") {
    const status = methods.getSignatureStatuses.getMockImplementation()!;
    methods.getSignatureStatuses.mockImplementation(() => {
      f.invalidate();
      return status();
    });
  }
  const result = execute({ ...options, submission: { ...options.submission, abortSignal: controller.signal } }, f.ui);
  if (issue === "after signing") expect((await result).status).toBe("pending");
  else await expect(result).rejects.toThrow();
  if (issue === "network" || issue === "account") expect(f.signTransaction).not.toHaveBeenCalled();
  expect(methods.sendTransaction).not.toHaveBeenCalled();
  expect(f.listeners.size).toBe(0);
});

it.each(["missing", "unverified", "extra slot", "two wallets", "local payer"] as const)(
  "requires separate sponsor and authority signatures (%s)",
  async (mode) => {
    const { options, payer, methods } = await transactionExample();
    const sponsor = await generateKeyPairSigner();
    const request = { ...options.request, feePayer: sponsor.address };
    const f = walletFixture(payer);
    const s = walletFixture(sponsor);
    const wallets = [{ ...f.wallet, partialSigning: mode === "unverified" ? undefined : true }];
    if (mode !== "missing" && mode !== "local payer") wallets.push({ ...s.wallet, partialSigning: true });
    if (mode === "extra slot")
      f.signTransaction.mockImplementation(async ({ transaction }) => [{ signedTransaction: await signPacket(sponsor, await signPacket(payer, transaction)) }]);
    const result = execute({ ...options, request }, { ...f.ui, wallets, coSigners: mode === "local payer" ? [sponsor] : [] });
    if (mode === "two wallets" || mode === "local payer") {
      expect((await result).status).toBe("completed");
      expect(f.approve.mock.calls[0][0]).toMatchObject({
        authority: payer.address,
        transaction: { feePayer: sponsor.address, signerAddresses: [sponsor.address, payer.address] },
      });
      expect(Object.values(getTransactionDecoder().decode(f.signTransaction.mock.calls[0][0].transaction).signatures)).toEqual([null, null]);
      expect(methods.sendTransaction).toHaveBeenCalledOnce();
    } else {
      await expect(result).rejects.toMatchObject({
        code: mode === "missing" ? "MISSING_REQUIRED_SIGNER" : mode === "extra slot" ? "INVALID_SIGNATURE" : "WALLET_VERSION_UNSUPPORTED",
      });
      if (mode !== "extra slot") expect(f.approve).not.toHaveBeenCalled();
      expect(methods.sendTransaction).not.toHaveBeenCalled();
    }
  },
);
