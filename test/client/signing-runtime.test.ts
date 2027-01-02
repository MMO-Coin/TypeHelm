import { AccountRole, getBase64EncodedWireTransaction } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { expect, it } from "vitest";
import { prepareTransaction, signPreparedTransaction, type TransactionPreparationRpc } from "../../src/transactions.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import { fundedSigner, SYSTEM_PROGRAM } from "../harness.js";

it("verifies a prepared sponsored v0 transaction in LiteSVM without submitting it", async () => {
  const svm = new LiteSVM().withSigverify(true);
  const payer = await fundedSigner(svm);
  const owner = await fundedSigner(svm);
  const recipient = await fundedSigner(svm);
  const balances = () => [payer, owner, recipient].map((s) => svm.getBalance(s.address));
  const before = balances();
  const connection = svmConnection(svm);
  // The in-process adapter has no genesis or height service.
  const expectedGenesisHash = svm.latestBlockhash();
  const rpc = {
    getGenesisHash: () => ({ send: async () => expectedGenesisHash }),
    getBlockHeight: () => ({ send: async () => 0n }),
    getLatestBlockhash: connection.rpc.getLatestBlockhash,
    simulateTransaction: connection.rpc.simulateTransaction,
  } as unknown as TransactionPreparationRpc;
  const transfer = {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: owner.address, role: AccountRole.WRITABLE_SIGNER },
      { address: recipient.address, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.of(2, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0),
  };
  const plan = await prepareTransaction(rpc, { feePayer: payer.address, instructions: [transfer] }, { expectedGenesisHash });
  const signed = await signPreparedTransaction(plan, [owner, payer]);
  const wire = getBase64EncodedWireTransaction(signed);
  const { value } = await connection.rpc.simulateTransaction(wire, { encoding: "base64", sigVerify: true }).send();
  expect(value.err).toBeNull();
  expect(value.unitsConsumed).toBeGreaterThan(0n);
  expect(balances()).toEqual(before);
  expect(connection.transactions).toHaveLength(0);
});
