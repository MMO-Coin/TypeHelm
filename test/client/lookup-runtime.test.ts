import { getTransferSolInstruction } from "@solana-program/system";
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { LiteSVM } from "litesvm";
import { expect, it } from "vitest";
import { optimizeBatch, planNextBatch } from "../../src/compute.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import { fundedSigner } from "../harness.js";
import { createTestTable } from "../lookup-table.js";

it("uses a warmed lookup table in both simulation and a signed v0 submission", async () => {
  const svm = new LiteSVM().withSigverify(true);
  const payer = await fundedSigner(svm);
  const recipients = await Promise.all(Array.from({ length: 4 }, async () => (await fundedSigner(svm)).address));
  const groups = recipients.map((destination) => [getTransferSolInstruction({ source: payer, destination, amount: 101n })]);
  const table = await createTestTable(svm, payer, [payer.address, ...recipients]);
  const { rpc } = svmConnection(svm);
  const options = { lookupTables: [table] };
  const cold = await optimizeBatch(rpc, payer, groups, options);
  expect(cold.lookup?.loadedAccounts).toBe(0);
  svm.warpToSlot(svm.getClock().slot + 1n);
  const start = svm.getBalance(recipients[0]!)!;
  const plan = await planNextBatch(rpc, payer, groups, options);
  expect(plan.groupCount).toBe(4);
  expect(plan.lookup).toMatchObject({ loadedAccounts: 4, bytesSaved: 90, tables: [table] });
  expect(plan.wireBytes).toBe(cold.wireBytes - 90);
  const tx = await pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
    (m) => appendTransactionMessageInstructions(plan.instructions, m),
    (m) => signTransactionMessageWithSigners(m),
  );
  const signature = await rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64" }).send();
  const receipt = await rpc.getTransaction(signature, { encoding: "json", maxSupportedTransactionVersion: 0 }).send();
  expect(receipt?.meta?.loadedAddresses?.writable).toEqual(expect.arrayContaining(recipients));
  expect(receipt?.meta?.loadedAddresses?.readonly).toEqual([]);
  for (const recipient of recipients) expect(svm.getBalance(recipient)).toBe(start + 101n);
});
