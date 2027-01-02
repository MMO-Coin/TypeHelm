import { getTransferSolInstruction } from "@solana-program/system";
import { getSignatureFromTransaction, type Base64EncodedWireTransaction } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { expect, it } from "vitest";
import { deriveExecutionId, executionMessageDigest } from "../../src/execution/identity.js";
import { createMemoryJournal } from "../../src/execution/memory.js";
import { reconcileExecution, type HistoryRpc } from "../../src/execution/reconciliation.js";
import { submitExecutionWithRetry } from "../../src/execution/retry.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import { prepareTransaction, signPreparedTransaction, type TransactionPreparationRpc } from "../../src/transactions.js";
import { fundedSigner } from "../harness.js";
import { append, example } from "../execution-journal.js";

it.each([0, 1] as const)("reconciles v%i after a dropped packet and lost reply without a second transfer", async (version) => {
  const svm = new LiteSVM().withSigverify(true);
  const payer = await fundedSigner(svm);
  const recipient = await fundedSigner(svm);
  const before = svm.getBalance(recipient.address)!;
  const { rpc: local } = svmConnection(svm);
  const base = (await example()).intent;
  const { genesisHash } = base;
  const reply = (value: unknown) => ({ send: async () => value });
  const wires: string[] = [];
  const rpc = {
    getGenesisHash: () => reply(genesisHash),
    getAccountInfo: () =>
      reply({ context: { slot: 0n }, value: { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] } }),
    getLatestBlockhash: local.getLatestBlockhash,
    getBlockHeight: () => reply(0n),
    simulateTransaction: (wire: Base64EncodedWireTransaction) => ({
      send: async () => {
        const { context, value } = await local.simulateTransaction(wire, { encoding: "base64", sigVerify: false }).send();
        return { context, value: { ...value, fee: 5000n, loadedAccountsDataSize: 2000000 } };
      },
    }),
    getTransaction: local.getTransaction,
    getSignatureStatuses: local.getSignatureStatuses,
    sendTransaction: (wire: Base64EncodedWireTransaction) => ({
      send: async () => {
        wires.push(wire);
        if (wires.length === 1) throw new TypeError("dropped before delivery");
        await local.sendTransaction(wire, { encoding: "base64" }).send();
        throw new TypeError("accepted but reply lost");
      },
    }),
  } as unknown as TransactionPreparationRpc & HistoryRpc;
  const transfer = getTransferSolInstruction({ source: payer, destination: recipient.address, amount: 12345n });
  const instructions = [
    { programAddress: transfer.programAddress, accounts: transfer.accounts.map(({ address, role }) => ({ address, role })), data: transfer.data },
  ];
  const intent = {
    ...base,
    programAddress: transfer.programAddress,
    authority: payer.address,
    feePayer: payer.address,
    beneficiary: recipient.address,
    instructions,
  };
  const executionId = await deriveExecutionId(intent);
  const journal = createMemoryJournal();
  const handle = await journal.begin(intent, { version, executionId, step: "direct", stepIndex: 0, attempt: 0 });
  await append(handle, { status: "planned" });
  const plan = await prepareTransaction(rpc, { version, feePayer: payer.address, instructions }, { expectedGenesisHash: genesisHash });
  const messageDigest = await executionMessageDigest(plan.messageBytes);
  await append(handle, { status: "prepared", preparation: { ...plan, messageDigest } });
  await append(handle, { status: "awaiting-signatures" });
  const signed = await signPreparedTransaction(plan, [payer]);
  const signature = getSignatureFromTransaction(signed);
  await append(handle, { status: "signed", messageDigest, signature });
  const options = {
    rpcEvidence: { rpc, genesisHash, version, operations: { submit: true, confirm: true, read: true } },
    delivery: { kind: "rpc" as const },
    delayMs: 1,
  };
  const run = () => submitExecutionWithRetry(handle, plan, signed, options);
  const attempts = await Promise.allSettled([run(), run()]);
  expect(attempts[0]).toMatchObject({ status: "fulfilled", value: { attempts: 2, status: "confirmed", signature } });
  expect(attempts[1]).toMatchObject({ status: "rejected", reason: { code: "EXECUTION_ALREADY_ACTIVE" } });
  expect(wires).toHaveLength(2);
  expect(wires[0]).toBe(wires[1]);
  const recovered = (await journal.recover(executionId))!;
  await expect(submitExecutionWithRetry(recovered, plan, signed, options)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  expect(await reconcileExecution(recovered, { expectedGenesisHash: genesisHash, providers: [rpc] })).toMatchObject({
    status: "confirmed",
    receipt: { signature },
  });
  expect(wires).toHaveLength(2);
  expect(svm.getBalance(recipient.address)).toBe(before + 12345n);
});
