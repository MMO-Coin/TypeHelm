import { getTransferSolInstruction } from "@solana-program/system";
import { type Base64EncodedWireTransaction, type Signature } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { expect, it, vi } from "vitest";
import { createTransactionCoordinator, resumeTransactionExecution, type TransactionCoordinatorOptions } from "../../src/execution/transaction-coordinator.js";
import { createMemoryOperationStore } from "../../src/execution/operation-store.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import { fundedSigner } from "../harness.js";
import { refund } from "../fixtures/production/operations.js";
import { reply } from "../execution-retry.js";

it.each([
  [0, false],
  [1, false],
  [0, true],
  [1, true],
] as const)("settles one signed v%i transfer batch after acceptance and a crash (sponsored %s)", async (version, sponsored) => {
  const svm = new LiteSVM().withSigverify(true);
  const source = await fundedSigner(svm),
    recipient = await fundedSigner(svm);
  const payer = sponsored ? await fundedSigner(svm) : source;
  const signers = sponsored ? [payer, source] : [source];
  const before = svm.getBalance(recipient.address)!;
  const payerBefore = svm.getBalance(payer.address)!;
  const total = 12345n;
  const fee = 5000n * BigInt(signers.length);
  const { rpc: local } = svmConnection(svm);
  const wires: string[] = [];
  const storage = createMemoryOperationStore();
  let crashed = false;
  const store = {
    ...storage,
    async compareAndSwap(...args: Parameters<typeof storage.compareAndSwap>) {
      if (wires.length && !crashed) {
        crashed = true;
        throw Error("lost the journal before recording the acknowledgement");
      }
      return storage.compareAndSwap(...args);
    },
  };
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
    sendTransaction: (wire: Base64EncodedWireTransaction) => ({
      send: async () => {
        wires.push(wire);
        return local.sendTransaction(wire, { encoding: "base64" }).send();
      },
    }),
  } as unknown as TransactionCoordinatorOptions["rpc"];
  const instructions = [12000n, 345n].map((amount) => {
    const ix = getTransferSolInstruction({ source, destination: recipient.address, amount });
    return { programAddress: ix.programAddress, accounts: ix.accounts.map(({ address, role }) => ({ address, role })), data: ix.data };
  });
  const verifyEffects = vi.fn(async () => (svm.getBalance(recipient.address) === before + total ? ("verified" as const) : ("mismatch" as const)));
  const options: TransactionCoordinatorOptions = {
    operation: { ...refund, programAddress: instructions[0].programAddress, beneficiary: recipient.address },
    store,
    rpc,
    authority: source.address,
    request: { version, feePayer: payer.address, instructions },
    verifyEffects,
    policy: { version: 1, maxTotalFeeLamports: fee, maxPriorityFeeLamports: 0n, maxRentLamports: 0n, maxTipLamports: 0n, maxTransactions: 1, maxAttempts: 2 },
    submission: {
      delivery: { kind: "rpc" },
      rpcEvidence: { rpc, version, genesisHash: refund.genesisHash, operations: { submit: true, confirm: true, read: true } },
      delayMs: 1,
    },
  };
  const c = await createTransactionCoordinator(options);
  const review = await c.prepareExecution();
  expect(review.transaction.signerAddresses).toHaveLength(signers.length);
  if (sponsored) await expect(c.submitExecution(review, [source])).rejects.toMatchObject({ code: "MISSING_REQUIRED_SIGNER" });
  await expect(c.submitExecution(review, signers)).rejects.toMatchObject({ code: "JOURNAL_UNAVAILABLE" });
  expect(c.entry.state.status).toBe("submitting");
  expect(wires).toHaveLength(1);
  const restored = await resumeTransactionExecution({ ...options, store: storage }, c.executionId);
  expect(restored.status).toBe("completed");
  expect(restored.budget.networkFeeLamports).toBe(fee);
  expect(verifyEffects).toHaveBeenCalledOnce();
  expect(svm.getBalance(recipient.address)).toBe(before + total);
  expect(payerBefore - svm.getBalance(payer.address)!).toBe(fee + (sponsored ? 0n : total));
  const unexpected = vi.fn(async () => signers);
  expect(await restored.execute(unexpected)).toBe("completed");
  expect(unexpected).not.toHaveBeenCalled();
  expect(wires).toHaveLength(1);
});
