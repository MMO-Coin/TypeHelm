// Read-only capture of public liquidity locks and their overlapping slot histories.
// Run after building the checkout. No wallet, signed transaction or custom RPC is used.
import { address, createSolanaRpc, getAddressDecoder, isWritableRole, mainnet, type Address } from "@solana/kit";
import { discoverLiquidity } from "../dist/compute.js";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

const endpoint = "https://api.mainnet-beta.solana.com";
const rpc = createSolanaRpc(mainnet(endpoint));
const inputMint = address("So11111111111111111111111111111111111111112");
const outputMint = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const ids = [
  "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
  "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4",
  "83v8iPyZihDEjDdY8RdZddyZNyUtXngz69Lgo9Kt5d6d",
  "7JuwJuNU88gurFnyWeiyGKbFmExMWcmRZntn9imEzdny",
  "FpCMFDFGYotvufJ7HrFHsWEiiQCGbkLCtwHiDnh7o28Q",
  "fAjTnZ9QqJkUmrr8cXutkYhpVge2qqtSZNt9qKn7YC2",
].map((s) => address(s));
const genesis = await rpc.getGenesisHash().send();
assert.equal(genesis, "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
const { pools, contextSlot } = await discoverLiquidity(rpc, { inputMint, outputMint }, { pools: ids });
assert.deepEqual(
  pools.map((p) => p.pool),
  ids,
);
const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const trader = { owner: key(1), source: key(2), destination: key(3) };
const locks = pools.map((p) => {
  const ix = p.bind(trader).build(1000000n, 1n);
  const keys = [...new Set(ix.accounts!.filter((a) => isWritableRole(a.role) && !Object.values(trader).includes(a.address)).map((a) => a.address))];
  assert(keys.includes(p.pool) && keys.length >= 4);
  return keys;
});
const end = await rpc.getSlot({ commitment: "confirmed" }).send();
assert(end >= contextSlot && end - contextSlot <= 32n);
const lookback = 120;
async function sample(keys: Address[]) {
  const raw = await rpc.getRecentPrioritizationFees(keys).send();
  const bySlot = new Map<number, string>();
  for (const f of raw) {
    assert(f.prioritizationFee >= 0n && f.prioritizationFee < 1n << 64n);
    if (f.slot > end || end - f.slot >= BigInt(lookback)) continue;
    assert(!bySlot.has(Number(f.slot)));
    bySlot.set(Number(f.slot), String(f.prioritizationFee));
  }
  assert(bySlot.size >= 100 && end - BigInt(Math.max(...bySlot.keys())) <= 5n);
  return bySlot;
}
const sets = [[], ...[0, 1, 2, 3, 4, 5].map((i) => [i]), [0, 1], [2, 3], [4, 5], [0, 2], [2, 4], [0, 4], [0, 2, 4]];
const windows: Map<number, string>[] = [];
for (const set of sets) {
  await wait(200);
  windows.push(await sample([...new Set(set.flatMap((i) => locks[i]!))]));
}
const slots = [...windows[0]!.keys()].filter((s) => windows.every((w) => w.has(s))).sort((a, b) => a - b);
assert(slots.length >= 100 && Number(end) - slots.at(-1)! <= 5);
const snapshot = {
  endpoint,
  genesis,
  inputMint,
  outputMint,
  contextSlot: Number(contextSlot),
  end: Number(end),
  locks,
  sets,
  rows: slots.map((s) => [s, ...windows.map((w) => w.get(s)!)]),
};
console.log(JSON.stringify(snapshot, null, 2));
