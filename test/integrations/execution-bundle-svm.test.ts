import { getSignatureFromTransaction, lamports, type Base64EncodedWireTransaction, type Transaction } from "@solana/kit";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import { it, expect } from "vitest";
import { executeProtectedBundle, type ProtectedBundleOptions } from "../../src/execution/node.js";
import { decodeTransaction } from "../../src/transactions.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import { bundleExample, receipt, transfer } from "../execution-bundle.js";
import { reply } from "../execution-retry.js";
import { key } from "../proof-f2.js";

// No live provider. Like MMO's offline Jito fixture, commit a fork only
// after every signed packet has succeeded on that same bank.
it.each([
  [0, false],
  [1, false],
  [0, true],
] as const)("executes a v%i ordered bank fork, rejecting joint overspend=%s", async (version, overspend) => {
  const f = await bundleExample(2, version);
  const source = f.payer.address;
  const destination = key(42);
  const amount = overspend ? 60000000n : 2000000n;
  let bank = new LiteSVM().withSigverify(true);
  for (const account of [source, destination, f.tip.recipient]) bank.airdrop(account, lamports(100000000n));
  const { rpc: local } = svmConnection(bank);
  const groups = f.groups.map((g, i) => {
    const transferIx = transfer(source, destination, amount + BigInt(i));
    return {
      ...g,
      operation: { ...g.operation, beneficiary: destination, programAddress: transferIx.programAddress },
      request: { version, feePayer: source, instructions: [transferIx, ...(i ? [transfer(source, f.tip.recipient, f.tip.lamports)] : [])] },
    };
  });
  Object.assign(f.methods, {
    getLatestBlockhash: local.getLatestBlockhash,
    getBlockHeight: () => reply(0n),
    simulateTransaction: (wire: Base64EncodedWireTransaction) => ({
      send: async () => {
        const { context, value } = await local.simulateTransaction(wire, { encoding: "base64", sigVerify: false }).send();
        return { context, value: { ...value, fee: 5000n, loadedAccountsDataSize: 2000000 } };
      },
    }),
  });
  const simulateBundle: ProtectedBundleOptions["simulateBundle"] = async (review) => {
    const staged = LiteSVM.fromBytes(bank.toBytes()).withSigverify(false).withTransactionHistory(0n);
    for (const { transaction } of review.members) {
      const unsigned: Transaction = { messageBytes: transaction.messageBytes, signatures: { [source]: null } };
      if (staged.sendTransaction(unsigned) instanceof FailedTransactionMetadata) return "mismatch";
    }
    return "verified";
  };
  f.send.mockImplementation(async (query, packets) => {
    const staged = LiteSVM.fromBytes(bank.toBytes());
    for (const [i, packet] of packets.entries()) {
      const tx = decodeTransaction(packet);
      if (getSignatureFromTransaction(tx) !== query.signatures[i] || staged.sendTransaction(tx) instanceof FailedTransactionMetadata)
        return receipt(query, "rejected");
    }
    bank = staged;
    f.land(query, packets);
    return receipt(query, "accepted");
  });
  const delta = 2n * amount + 1n;
  const options: ProtectedBundleOptions = {
    ...f.options,
    groups,
    simulateBundle,
    verifyEffects: async (txs) =>
      txs.every((tx) => bank.getTransaction(tx.signature)) &&
      bank.getBalance(source) === 100000000n - delta - 11000n &&
      bank.getBalance(destination) === 100000000n + delta &&
      bank.getBalance(f.tip.recipient) === 100001000n
        ? "verified"
        : "mismatch",
  };
  if (overspend) {
    await expect(executeProtectedBundle(options, f.approve)).rejects.toThrow(/Joint simulation/);
    expect(bank.getBalance(source)).toBe(100000000n);
    expect(bank.getBalance(destination)).toBe(100000000n);
    expect(f.approve).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  } else {
    const result = await executeProtectedBundle(options, f.approve);
    expect(result.status).toBe("completed");
    expect(f.send).toHaveBeenCalledOnce();
  }
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
});
