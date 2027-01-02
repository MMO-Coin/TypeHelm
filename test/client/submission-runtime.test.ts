import { AccountRole, getSignatureFromTransaction } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { expect, it } from "vitest";
import { svmConnection } from "../../src/tools/svmrpc.js";
import {
  prepareTransaction,
  signPreparedTransaction,
  submitAndConfirmTransaction,
  confirmSubmittedTransaction,
  readTransaction,
  type TransactionReadRpc,
  type TransactionPreparationRpc,
  type RpcCapabilityEvidence,
} from "../../src/transactions.js";
import { fundedSigner, SYSTEM_PROGRAM } from "../harness.js";

it("executes a single sponsored v0 transfer and reconciles its payer signature in local LiteSVM", async () => {
  const svm = new LiteSVM().withSigverify(true);
  const payer = await fundedSigner(svm);
  const owner = await fundedSigner(svm);
  const recipient = await fundedSigner(svm);
  const connection = svmConnection(svm);
  const genesisHash = svm.latestBlockhash();
  // Supply only the missing identity and height services. Submission and status use the local adapter.
  const rpc = {
    ...connection.rpc,
    getGenesisHash: () => ({ send: async () => genesisHash }),
    getBlockHeight: () => ({ send: async () => 0n }),
  } as unknown as TransactionPreparationRpc & TransactionReadRpc;
  const rpcEvidence: RpcCapabilityEvidence = { rpc, genesisHash, version: 0, operations: { submit: true, confirm: true } };
  const transfer = {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: owner.address, role: AccountRole.WRITABLE_SIGNER },
      { address: recipient.address, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.of(2, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0),
  };
  const balance = () => [payer, owner, recipient].map((signer) => svm.getBalance(signer.address)!);
  const [payerStart, ownerStart, recipientStart] = balance();
  const plan = await prepareTransaction(rpc, { feePayer: payer.address, instructions: [transfer] }, { expectedGenesisHash: genesisHash });
  const signed = await signPreparedTransaction(plan, [owner, payer]);
  const receipt = await submitAndConfirmTransaction(plan, signed, { rpcEvidence, confirmationTimeoutMs: 1000 });
  expect(receipt).toEqual({ version: 0, signature: getSignatureFromTransaction(signed), commitment: "confirmed", slot: 0n });
  expect(await confirmSubmittedTransaction(plan)).toEqual(receipt);
  const history = await readTransaction(rpc, receipt.signature, { expectedGenesisHash: genesisHash });
  expect(history).toMatchObject({ version: 0, signature: receipt.signature, slot: receipt.slot, err: null, signerAddresses: [payer.address, owner.address] });
  expect(history?.messageBytes).toEqual(signed.messageBytes);
  expect(history?.instructions).toContainEqual(transfer);
  expect(history?.meta?.logMessages).toEqual(connection.transactions[0].meta.logs());
  await expect(submitAndConfirmTransaction(plan, signed, { rpcEvidence })).rejects.toMatchObject({ code: "ALREADY_SUBMITTED" });
  expect(connection.transactions).toHaveLength(1);
  expect(connection.transactions[0].signature).toBe(receipt.signature);
  expect(balance()).toEqual([payerStart - 10000n, ownerStart - 100n, recipientStart + 100n]);
});
