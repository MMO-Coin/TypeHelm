import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
} from "@solana/kit";
import { LiteSVM } from "litesvm";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { build } from "../../src/compiler/index.js";
import { optimizeTransaction } from "../../src/compute.js";
import { writeClient } from "../../src/tools/clientgen.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import { BN, SYSTEM_PROGRAM, deployExample, expectOk, fundedSigner, ix, pda, send } from "../harness.js";

it("caps the priority fee independently of vault transfers and rent across a CPI", async () => {
  const program = await deployExample("vault", { svm: new LiteSVM().withSigverify(true) });
  const { svm } = program;
  const owner = await fundedSigner(svm);
  const [vault] = await pda(program.programId, ["vault", owner.address]);
  const accounts = [
    { address: owner.address, signer: owner, writable: true },
    { address: vault, writable: true },
  ];
  const system = { address: SYSTEM_PROGRAM };
  expectOk(await send(svm, owner, [ix(program, "open", {}, [...accounts, system])]));
  const rent = svm.getBalance(vault)!;
  const start = svm.getBalance(owner.address)!;
  const instructions = [
    ix(program, "deposit", { amount: new BN(100_000) }, [...accounts, system]),
    ix(program, "withdraw", { amount: new BN(40_000) }, accounts),
  ];
  const plan = await optimizeTransaction(svmConnection(svm).rpc, owner.address, instructions, {
    microLamportsPerCU: 1_000_000n,
    maxPriorityFeeLamports: 10n,
  });
  expect(plan.priorityFeeLamports).toBe(10n);
  expect(svm.getBalance(vault)).toBe(rent);
  expect(svm.getBalance(owner.address)).toBe(start);
  const result = expectOk(await send(svm, owner, [...plan.instructions]));
  expect(result.computeUnitsConsumed()).toBe(BigInt(plan.unitsConsumed));
  expect(svm.getBalance(vault)).toBe(rent + 60_000n);
  expect(start - svm.getBalance(owner.address)!).toBe(60_000n + 5_000n + 10n);
});

it("reduces the actual payer debit for a sponsored v0 increment without changing its effect or signers", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  mkdirSync(path.join(root, "target"), { recursive: true });
  const out = mkdtempSync(path.join(root, "target", "compute-"));
  try {
    const programId = (await generateKeyPairSigner()).address;
    const result = build(path.join(root, "examples/counter.ts"), out, programId);
    const file = writeClient(result.idl, path.join(out, "counter.client.ts")).path;
    const c: typeof import("../golden/counter.client.js").counter = (await import(pathToFileURL(file).href)).counter;
    const svm = new LiteSVM().withSigverify(true);
    svm.addProgramFromFile(programId, result.soPath);
    const connection = svmConnection(svm);
    const payer = await fundedSigner(svm);
    const authority = await fundedSigner(svm);
    const [counter] = await c.pdas.counter({ authority });
    await c.sendInstructions(connection, payer, [await c.initialize({ authority })]);
    const count = async () => (await c.accounts.Counter.fetch(connection.rpc, counter))!.count;
    const ix = await c.increment({ authority, counter }, { by: 1n });
    const original = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageComputeUnitLimit(200_000, m),
      (m) => setTransactionMessageComputeUnitPrice(10_000n, m),
      (m) => appendTransactionMessageInstructions([ix], m),
    ).instructions;
    const balance = () => svm.getBalance(payer.address)!;
    const start = balance();
    await c.sendInstructions(connection, payer, original);
    const afterFirst = balance();
    expect(await count()).toBe(1n);
    const plan = await optimizeTransaction(connection.rpc, payer, original);
    expect(plan.originalPriorityFeeLamports).toBe(2000n);
    expect(plan.microLamportsPerCU).toBe(10_000n);
    expect(plan.transactionFeeLamports).toBeNull();
    expect(plan.priorityFeeLamports).toBeLessThan(2000n);
    expect(connection.transactions).toHaveLength(2);
    expect(balance()).toBe(afterFirst);
    expect(await count()).toBe(1n);

    await c.sendInstructions(connection, payer, plan.instructions);
    const saved = start - afterFirst - (afterFirst - balance());
    expect(saved).toBe(2000n - plan.priorityFeeLamports);
    expect(connection.transactions.at(-1)!.meta.computeUnitsConsumed()).toBe(BigInt(plan.unitsConsumed));
    expect(await count()).toBe(2n);
    expect(connection.transactions).toHaveLength(3);
    const unauthorized = await c.increment({ authority: payer, counter }, { by: 1n });
    await expect(optimizeTransaction(connection.rpc, payer, [unauthorized])).rejects.toThrow(/Probe simulation failed/);
    expect(await count()).toBe(2n);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
