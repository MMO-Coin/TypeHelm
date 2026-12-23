import { getTransferSolInstruction } from "@solana-program/system";
import { LiteSVM } from "litesvm";
import { expect, it } from "vitest";
import { planLookupRetirement, planLookupTable, planNextBatch } from "../../src/compute.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import { expectOk, fundedSigner, send, SYSTEM_PROGRAM } from "../harness.js";
import { createTestTable } from "../lookup-table.js";

async function fixture(n = 28) {
  const svm = new LiteSVM().withSigverify(true);
  const payer = await fundedSigner(svm);
  const keys = await Promise.all(Array.from({ length: n }, async () => (await fundedSigner(svm)).address));
  const groups = keys.map((destination) => [getTransferSolInstruction({ source: payer, destination, amount: 101n })]);
  const { rpc } = svmConnection(svm);
  const options = { reusableAddresses: [payer.address, SYSTEM_PROGRAM, keys[0]!, ...keys], maxRentLamports: 20_000_000n };
  const advance = () => svm.warpToSlot(svm.getClock().slot + 1n);
  return { svm, payer, rpc, groups, keys, options, advance };
}

it("funds only enough shared keys for one message and waits for warmup", async () => {
  const { svm, payer, rpc, groups, options, keys, advance } = await fixture();
  const start = svm.getBalance(payer.address);
  const plan = await planLookupTable(rpc, payer, groups, options);
  expect(plan.action).toBe("create");
  expect(plan.addedAddresses).toEqual(keys.slice(0, plan.addedAddresses.length));
  expect(plan.setupTransactions.map((t) => t.length)).toEqual([2]);
  expect(plan.projectedBytes!).toBeLessThanOrEqual(1232);
  expect(plan.projectedBytes! + 31).toBeGreaterThan(1232);
  expect(await planLookupTable(rpc, payer, groups, { ...options, maxRentLamports: plan.rentLamports - 1n })).toMatchObject({
    action: "skip",
    reason: "rent",
    setupTransactions: [],
  });
  expect(svm.getBalance(payer.address)).toBe(start);
  expectOk(await send(svm, payer, plan.setupTransactions[0]!));
  expect(svm.getBalance(plan.table!)).toBe(plan.rentLamports);
  const use = { ...options, lookupTables: plan.lookupTables, maxRentLamports: 0n };
  expect(await planLookupTable(rpc, payer, groups, use)).toMatchObject({ action: "wait", setupTransactions: [] });
  advance();
  expect(await planLookupTable(rpc, payer, groups, use)).toMatchObject({ action: "reuse", rentLamports: 0n });
  const result = await planNextBatch(rpc, payer, groups, { lookupTables: plan.lookupTables, microLamportsPerCU: 1n });
  expect(result.wireBytes).toBe(plan.projectedBytes);
  expect(result.remainingGroups).toBe(0);
  expectOk(await send(svm, payer, [...result.instructions]));
});

it("extends an owned table using the actual top-up and never repeats an entry", async () => {
  const { svm, payer, rpc, groups, options, keys, advance } = await fixture();
  const table = await createTestTable(svm, payer, keys.slice(0, 3));
  advance();
  const before = svm.getBalance(table)!;
  const plan = await planLookupTable(rpc, payer, groups, { ...options, lookupTables: [table, table] });
  expect(plan).toMatchObject({ action: "extend", table });
  expect(plan.addedAddresses).toEqual(keys.slice(3, 3 + plan.addedAddresses.length));
  expect(plan.setupTransactions[0]).toHaveLength(1);
  expectOk(await send(svm, payer, plan.setupTransactions[0]!));
  expect(svm.getBalance(table)! - before).toBe(plan.rentLamports);
  advance();
  expect(await planLookupTable(rpc, payer, groups, { ...options, lookupTables: [table] })).toMatchObject({ action: "reuse" });
});

it("uses separate deactivation and close steps and refunds the authority after cooldown", async () => {
  const { svm, payer, rpc, keys, advance } = await fixture(2);
  const table = await createTestTable(svm, payer, keys);
  const rent = svm.getBalance(table)!;
  await expect(planLookupRetirement(rpc, await fundedSigner(svm), table)).rejects.toThrow(/authority/);
  const retire = () => planLookupRetirement(rpc, payer, table);
  const stop = await retire();
  expect(stop.action).toBe("deactivate");
  expectOk(await send(svm, payer, stop.instructions));
  expect(await retire()).toMatchObject({ action: "wait", instructions: [] });
  svm.warpToSlot(svm.getClock().slot + 600n);
  expect(await retire()).toMatchObject({ action: "wait", instructions: [] });
  const hashes = svm.getSlotHashes();
  hashes[0]!.slot = svm.getClock().slot;
  svm.setSlotHashes(hashes);
  advance();
  const close = await retire();
  expect(close).toMatchObject({ action: "close", balanceLamports: rent });
  const before = svm.getBalance(payer.address)!;
  expectOk(await send(svm, payer, close.instructions));
  expect(svm.getAccount(table).exists).toBe(false);
  expect(svm.getBalance(payer.address)! - before).toBe(rent - 5000n);
});

it("skips unnecessary and impossible setups and respects cancellation", async () => {
  const { payer, rpc, groups, options } = await fixture();
  expect(await planLookupTable(rpc, payer, groups.slice(0, 3), options)).toMatchObject({ reason: "fits", rentLamports: 0n });
  expect(await planLookupTable(rpc, payer, groups, { ...options, reusableAddresses: [payer.address, SYSTEM_PROGRAM] })).toMatchObject({
    reason: "capacity",
    setupTransactions: [],
  });
  expect(await planLookupTable(rpc, payer, groups, { ...options, maxWireBytes: 160 })).toMatchObject({ reason: "capacity" });
  await expect(planLookupTable(rpc, payer, groups, { ...options, maxRentLamports: -1n })).rejects.toThrow(/lamports/);
  await expect(planLookupTable(rpc, payer, groups, { ...options, abortSignal: AbortSignal.abort() })).rejects.toThrow();
});

it("splits a long setup at the v0 packet limit without splitting the actual batch", async () => {
  const { svm, payer, rpc, groups, options, advance } = await fixture(48);
  const plan = await planLookupTable(rpc, payer, groups, options);
  expect(plan.setupTransactions).toHaveLength(2);
  for (const tx of plan.setupTransactions) expectOk(await send(svm, payer, tx));
  expect(svm.getBalance(plan.table!)).toBe(plan.rentLamports);
  advance();
  const result = await planNextBatch(rpc, payer, groups, { lookupTables: plan.lookupTables });
  expect(result.remainingGroups).toBe(0);
  expectOk(await send(svm, payer, [...result.instructions]));
});

it("reuses another authority's table but never extends or retires it", async () => {
  const { svm, payer, rpc, groups, options, keys, advance } = await fixture();
  const other = await fundedSigner(svm);
  const partial = await createTestTable(svm, other, keys.slice(0, 3));
  advance();
  const plan = await planLookupTable(rpc, payer, groups, { ...options, lookupTables: [partial] });
  expect(plan.action).toBe("create");
  expect(plan.table).not.toBe(partial);
  expect(plan.addedAddresses.some((k) => keys.slice(0, 3).includes(k))).toBe(false);
  expectOk(await send(svm, payer, plan.setupTransactions[0]!));
  advance();
  expect(await planLookupTable(rpc, payer, groups, { ...options, lookupTables: plan.lookupTables })).toMatchObject({ action: "reuse" });
  await expect(planLookupRetirement(rpc, payer, partial)).rejects.toThrow(/authority/);
});

it("credits prepaid rent and declines an occupied creation address", async () => {
  const { svm, payer, rpc, groups, options, keys, advance } = await fixture();
  const table = await createTestTable(svm, payer, keys.slice(0, 2));
  expect(await planLookupTable(rpc, payer, groups, options)).toMatchObject({ action: "skip", reason: "occupied", setupTransactions: [] });
  const preload = getTransferSolInstruction({ source: payer, destination: table, amount: 4_000_000n });
  expectOk(await send(svm, payer, [preload]));
  const prepaid = svm.getBalance(table)!;
  advance();
  const plan = await planLookupTable(rpc, payer, groups, { ...options, maxRentLamports: 0n, lookupTables: [table] });
  expect(plan).toMatchObject({ action: "extend", rentLamports: 0n, table });
  expectOk(await send(svm, payer, plan.setupTransactions[0]!));
  expect(svm.getBalance(table)).toBe(prepaid);
});

it("ignores retiring tables and fails closed on missing tables or invalid slot history", async () => {
  const { svm, payer, rpc, groups, options, keys, advance } = await fixture();
  const table = await createTestTable(svm, payer, keys);
  advance();
  const stop = await planLookupRetirement(rpc, payer, table);
  expectOk(await send(svm, payer, stop.instructions));
  const plan = await planLookupTable(rpc, payer, groups, { ...options, lookupTables: [table] });
  expect(plan.lookupTables).not.toContain(table);
  expect(plan.setupTransactions).toHaveLength(0);
  await expect(planLookupTable(rpc, payer, groups, { ...options, lookupTables: [keys[0]!] })).rejects.toThrow(/invalid lookup table/);
  advance();
  svm.setSlotHashes([]);
  await expect(planLookupRetirement(rpc, payer, table)).rejects.toThrow(/SlotHashes/);
});
