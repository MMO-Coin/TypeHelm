import { AccountRole } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { expect, it, vi } from "vitest";
import { optimizeTransaction } from "../../src/compute.js";
import { estimateTransactionResources, type ResourceEstimationRpc } from "../../src/transactions.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import { fundedSigner, SYSTEM_PROGRAM } from "../harness.js";

it("matches the existing v0 optimizer on a sponsored LiteSVM transfer without changing balances", async () => {
  const svm = new LiteSVM().withSigverify(true);
  const payer = await fundedSigner(svm);
  const owner = await fundedSigner(svm);
  const recipient = await fundedSigner(svm);
  const connection = svmConnection(svm);
  const balances = () => [payer, owner, recipient].map((signer) => svm.getBalance(signer.address));
  const before = balances();
  const instructions = [
    {
      programAddress: SYSTEM_PROGRAM,
      accounts: [
        { address: owner.address, role: AccountRole.WRITABLE_SIGNER },
        { address: recipient.address, role: AccountRole.WRITABLE },
      ],
      data: Uint8Array.of(2, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0),
    },
  ];
  const microLamportsPerCU = 10000n;
  const previous = await optimizeTransaction(connection.rpc, payer.address, instructions, { microLamportsPerCU });
  const { value: lifetime } = await connection.rpc.getLatestBlockhash().send();
  // The test adapter has no genesis or fee service. Keep its real LiteSVM simulator.
  const expectedGenesisHash = lifetime.blockhash;
  const rpc = {
    getGenesisHash: () => ({ send: async () => expectedGenesisHash }),
    simulateTransaction: vi.fn(connection.rpc.simulateTransaction),
  } as unknown as ResourceEstimationRpc;
  const result = await estimateTransactionResources(rpc, { feePayer: payer, instructions, microLamportsPerCU }, lifetime, { expectedGenesisHash });
  expect(rpc.simulateTransaction).toHaveBeenCalledTimes(2);
  expect(result.unitsConsumed).toBe(previous.unitsConsumed);
  expect(result.resources.computeUnitLimit).toBe(previous.unitLimit);
  expect(result.fees.priorityFeeLamports).toBe(previous.priorityFeeLamports);
  expect(result.fees.transactionFeeLamports).toBeNull();
  expect(result.size.signatureCount).toBe(2);
  expect(balances()).toEqual(before);
  expect(connection.transactions).toHaveLength(0);
});
