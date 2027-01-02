import { getTransferSolInstruction } from "@solana-program/system";
import type { Base64EncodedWireTransaction, Signature } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { expect, it, vi } from "vitest";
import { executeWalletTransaction } from "../../src/execution/wallet/adapter.js";
import { createMemoryOperationStore } from "../../src/execution/operation-store.js";
import type { TransactionCoordinatorOptions } from "../../src/execution/transaction-coordinator.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import { fundedSigner } from "../harness.js";
import { refund } from "../fixtures/production/operations.js";
import { reply } from "../execution-retry.js";
import { walletFixture } from "../wallet.js";

it.each([
  [0, false],
  [1, false],
  [0, true],
  [1, true],
] as const)("lands a wallet-approved v%i transfer exactly once in LiteSVM (sponsored %s)", async (version, sponsored) => {
  const svm = new LiteSVM().withSigverify(true);
  const authority = await fundedSigner(svm);
  const recipient = await fundedSigner(svm);
  const payer = sponsored ? await fundedSigner(svm) : authority;
  const before = svm.getBalance(recipient.address)!;
  const payerBefore = svm.getBalance(payer.address)!;
  const sourceBefore = svm.getBalance(authority.address)!;
  const amount = 12345n;
  const fee = sponsored ? 10000n : 5000n;
  const { rpc: local } = svmConnection(svm);
  const send = vi.fn((wire: Base64EncodedWireTransaction) => local.sendTransaction(wire, { encoding: "base64" }));
  // Supply the cluster metadata and fee fields missing from the in-process RPC.
  const rpc = {
    getGenesisHash: () => reply(refund.genesisHash),
    getAccountInfo: () =>
      reply({ context: { slot: 0n }, value: { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] } }),
    getLatestBlockhash: local.getLatestBlockhash,
    getBlockHeight: () => reply(0n),
    simulateTransaction: (wire: Base64EncodedWireTransaction) => ({
      send: async () => {
        const { context, value } = await local.simulateTransaction(wire, { encoding: "base64", sigVerify: false }).send();
        return { context, value: { ...value, fee, loadedAccountsDataSize: 2000000 } };
      },
    }),
    getSignatureStatuses: local.getSignatureStatuses,
    getTransaction: (signature: Signature) => ({
      send: async () => {
        const tx = await local.getTransaction(signature, { encoding: "base64", maxSupportedTransactionVersion: version }).send();
        return tx && { ...tx, meta: { ...tx.meta, fee } };
      },
    }),
    sendTransaction: send,
  } as unknown as TransactionCoordinatorOptions["rpc"];
  const ix = getTransferSolInstruction({ source: authority, destination: recipient.address, amount });
  const instruction = { programAddress: ix.programAddress, accounts: ix.accounts.map(({ address, role }) => ({ address, role })), data: ix.data };
  const options: TransactionCoordinatorOptions = {
    operation: { ...refund, programAddress: ix.programAddress, beneficiary: recipient.address },
    store: createMemoryOperationStore(),
    rpc,
    authority: authority.address,
    request: { version, feePayer: payer.address, instructions: [instruction] },
    verifyEffects: async () => (svm.getBalance(recipient.address) === before + amount ? "verified" : "mismatch"),
    policy: { version: 1, maxTotalFeeLamports: fee, maxPriorityFeeLamports: 0n, maxRentLamports: 0n, maxTipLamports: 0n, maxTransactions: 1, maxAttempts: 2 },
    submission: {
      delivery: { kind: "rpc" },
      rpcEvidence: { rpc, version, genesisHash: refund.genesisHash, operations: { submit: true, confirm: true, read: true } },
      delayMs: 1,
    },
  };
  const user = walletFixture(authority, [version]);
  const sponsor = walletFixture(payer, [version]);
  const transfer = { mint: null, amount };
  const wallet = {
    ...user.ui,
    wallets: (sponsored ? [user, sponsor] : [user]).map((f) => ({ ...f.wallet, partialSigning: sponsored })),
    effects: { tokenAmounts: [transfer], expectedBalanceChanges: [{ ...transfer, account: recipient.address }], minimumOutput: transfer },
  };
  const result = await executeWalletTransaction(options, wallet);
  expect(result.status).toBe("completed");
  expect(await executeWalletTransaction(options, wallet, result.executionId)).toEqual(result);
  expect(user.approve).toHaveBeenCalledOnce();
  expect(user.signTransaction).toHaveBeenCalledOnce();
  expect(sponsor.signTransaction).toHaveBeenCalledTimes(sponsored ? 1 : 0);
  expect(send).toHaveBeenCalledOnce();
  expect(svm.getBalance(recipient.address)).toBe(before + amount);
  expect(svm.getBalance(payer.address)).toBe(payerBefore - fee - (sponsored ? 0n : amount));
  expect(svm.getBalance(authority.address)).toBe(sourceBefore - amount - (sponsored ? 0n : fee));
});
