// Read finalized same-direction Raydium and Orca fills without writing raw transactions or trader accounts.
import { getAddressDecoder, getBase58Encoder, isSignature } from "@solana/kit";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
import { tickPrice } from "../dist/concentrated.js";
import { concentratedLiquidityQuote, constantProductQuote } from "../dist/compute.js";

const orca = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const whirlpool = "83v8iPyZihDEjDdY8RdZddyZNyUtXngz69Lgo9Kt5d6d";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const dir = new URL("../test/fixtures/transactions/", import.meta.url);
type Pool = { pool: string; locked: string[]; tradeFeeMillionths: number };
const { wsol, usdc, routes, program, genesis }: { wsol: string; usdc: string; routes: Pool[]; program: string; genesis: string } = JSON.parse(
  readFileSync(new URL("mainnet-swap-routes.json", dir), "utf8"),
);
type Ix = { programIdIndex: number; accounts: number[]; data: string };
type Balance = { accountIndex: number; mint: string; programId: string; uiTokenAmount: { amount: string } };
type Receipt = {
  slot: number;
  version: number | "legacy";
  transaction: { signatures: string[]; message: { accountKeys: string[] } };
  meta: {
    fee: number;
    err: unknown;
    loadedAddresses?: { writable: string[]; readonly: string[] };
    innerInstructions: { instructions: Ix[] }[];
    logMessages: string[];
    preTokenBalances: Balance[];
    postTokenBalances: Balance[];
  };
};
const key = (b: Buffer, i: number) => getAddressDecoder().decode(b, i);
const disc = (s: string) => createHash("sha256").update(s).digest().subarray(0, 8);
const Q = 1n << 64n;
async function rpc<T>(method: "getGenesisHash" | "getTransaction" | "getAccountInfo", params: unknown[]): Promise<T> {
  const r = await fetch("https://api.mainnet-beta.solana.com", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(18000),
  });
  if (!r.ok) throw Error("RPC HTTP " + r.status);
  const body = await r.json();
  if (body.id !== 1 || body.error || body.result == null) throw Error("Missing " + method + " result");
  return body.result;
}
assert.equal(await rpc("getGenesisHash", []), genesis);
const account = await rpc<{ value: { owner: string; data: [string, string] } }>("getAccountInfo", [whirlpool, { encoding: "base64", commitment: "finalized" }]);
assert.equal(account.value.owner, orca);
const pool = Buffer.from(account.value.data[0], "base64");
assert(pool.subarray(0, 8).equals(disc("account:Whirlpool")));
assert(key(pool, 101) === wsol && key(pool, 181) === usdc && pool.readUInt16LE(41) === 1 && pool.readUInt16LE(43) === 1);
const feeRate = pool.readUInt16LE(45);

function extract(tx: Receipt, signature: string) {
  const { meta, transaction, slot } = tx;
  assert(meta.err === null && transaction.signatures[0] === signature && Number.isSafeInteger(slot) && Number.isSafeInteger(meta.fee));
  const keys = [...transaction.message.accountKeys, ...(meta.loadedAddresses?.writable ?? []), ...(meta.loadedAddresses?.readonly ?? [])];
  const events = new Map<string, Buffer>();
  const stack: string[] = [];
  for (const line of meta.logMessages) {
    const call = /^Program (\w+) invoke \[\d+\]$/.exec(line);
    if (call) stack.push(call[1]!);
    if (/^Program \w+ (success|failed:)/.test(line)) stack.pop();
    const id = stack.at(-1);
    if (!line.startsWith("Program data: ") || (id !== orca && id !== program)) continue;
    const bytes = Buffer.from(line.slice(14), "base64");
    if (!bytes.subarray(0, 8).equals(disc(id === orca ? "event:Traded" : "event:SwapEvent"))) continue;
    const address = key(bytes, 8);
    assert(!events.has(address));
    events.set(address, bytes);
  }
  const group = meta.innerInstructions.find((g) => g.instructions.some((i) => keys[i.programIdIndex] === orca && keys[i.accounts[4]!] === whirlpool));
  assert(group);
  const orcas = group.instructions.filter((i) => keys[i.programIdIndex] === orca && keys[i.accounts[4]!] === whirlpool);
  assert.equal(orcas.length, 1);
  const ix = orcas[0]!,
    raw = Buffer.from(getBase58Encoder().encode(ix.data));
  const e = events.get(whirlpool)!;
  assert(e.length === 121 && raw.subarray(0, 8).equals(disc("global:swap_v2")) && raw[40] === 1 && raw[41] === e[40]);
  const forward = e[40] === 1,
    inputMint = forward ? wsol : usdc,
    outputMint = forward ? usdc : wsol;
  const source = ix.accounts[forward ? 7 : 9]!,
    destination = ix.accounts[forward ? 9 : 7]!;
  assert(source !== destination);
  function delta(index: number, mint: string, vault: string) {
    assert.equal(keys[index], vault);
    function balance(rows: Balance[]) {
      const rowsFor = rows.filter((r) => r.accountIndex === index && r.mint === mint && r.programId === token);
      assert.equal(rowsFor.length, 1);
      return BigInt(rowsFor[0]!.uiTokenAmount.amount);
    }
    return balance(meta.postTokenBalances) - balance(meta.preTokenBalances);
  }
  const u = (i: number) => e.readBigUInt64LE(i);
  const p = u(41) + Q * u(49),
    q = u(57) + Q * u(65);
  const input = u(73),
    output = u(81),
    fee = u(105) + u(113),
    net = input - fee;
  assert(raw.readBigUInt64LE(8) === input && raw.readBigUInt64LE(16) <= output && net > 0n && output > 0n && !u(89) && !u(97));
  assert.equal(fee, (input * BigInt(feeRate) + 999999n) / 1000000n);
  assert.equal(delta(ix.accounts[forward ? 8 : 10]!, inputMint, key(pool, forward ? 133 : 213)), input);
  assert.equal(delta(ix.accounts[forward ? 10 : 8]!, outputMint, key(pool, forward ? 213 : 133)), -output);
  // Invert the rounded Whirlpool price step. Reject ambiguous liquidity or tick crossings.
  let lo = -443636,
    hi = 443636;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (tickPrice(mid) <= p) lo = mid;
    else hi = mid;
  }
  assert(p > tickPrice(lo) && p < tickPrice(hi) && q > tickPrice(lo) && q < tickPrice(hi), "tick boundary");
  const change = forward ? p - q : q - p;
  assert(change > 0n);
  const lower = 1n + (forward ? ((q - 1n) * net * p) / ((change + 1n) * Q) : (net * Q) / (change + 1n));
  const liquidity = forward ? (q * net * p) / (change * Q) : (net * Q) / change;
  assert.equal(lower, liquidity, "ambiguous liquidity");
  const endTick = forward ? lo : hi;
  const quote = concentratedLiquidityQuote({ aToB: forward, sqrtPriceX64: p, liquidity, feeMillionths: BigInt(feeRate), ticks: [], endTick });
  assert.equal(quote(input), output);
  const cp = [];
  for (const inst of group.instructions) {
    if (keys[inst.programIdIndex] !== program) continue;
    const row = routes.find((r) => r.pool === keys[inst.accounts[3]!]);
    if (!row || inst.accounts[4] !== source || inst.accounts[5] !== destination) continue;
    const bytes = events.get(row.pool)!;
    const data = Buffer.from(getBase58Encoder().encode(inst.data));
    const read = (i: number) => bytes.readBigUInt64LE(i);
    assert(bytes.length === 170 && bytes[88] === 1 && data.subarray(0, 8).equals(disc("global:swap_base_input")));
    assert(key(bytes, 89) === inputMint && key(bytes, 121) === outputMint && !read(72) && !read(80) && !read(161));
    assert(data.readBigUInt64LE(8) === read(56) && data.readBigUInt64LE(16) <= read(64));
    assert.equal(delta(inst.accounts[6]!, inputMint, row.locked[forward ? 1 : 2]!), read(56));
    assert.equal(delta(inst.accounts[7]!, outputMint, row.locked[forward ? 2 : 1]!), -read(64));
    assert.equal(read(153), (read(56) * BigInt(row.tradeFeeMillionths) + 999999n) / 1000000n);
    assert.equal(constantProductQuote(read(40), read(48), BigInt(row.tradeFeeMillionths))(read(56)), read(64));
    cp.push({ pool: row.pool, reserveIn: read(40), reserveOut: read(48), feeMillionths: row.tradeFeeMillionths, input: read(56), output: read(64) });
  }
  assert(cp.length && new Set(cp.map((r) => r.pool)).size === cp.length, "no matching Raydium leg");
  return {
    signature,
    slot,
    feeLamports: meta.fee,
    forward,
    orca: { pool: whirlpool, sqrtPriceX64: p, postPriceX64: q, endTick, liquidity, feeMillionths: feeRate, input, output },
    raydium: cp,
  };
}
const verify = process.argv.includes("--verify");
const saved = verify ? JSON.parse(readFileSync(new URL("mainnet-multi-dex.json", dir), "utf8")) : undefined;
const ids: string[] = verify ? saved.rows.map((r: { signature: string }) => r.signature) : process.argv.slice(2);
assert(ids.length && ids.length <= 64 && new Set(ids).size === ids.length && ids.every(isSignature));
const rows = [];
for (const signature of ids) {
  await wait(1400);
  const tx = await rpc<Receipt>("getTransaction", [signature, { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 1 }]);
  try {
    rows.push(extract(tx, signature));
  } catch (err) {
    if (verify) throw err;
    console.error("Excluded slot", tx.slot, err instanceof Error ? err.message : "invalid");
  }
}
assert(rows.length);
const data = JSON.stringify({ genesis, wsol, usdc, rows }, (_, v) => (typeof v === "bigint" ? String(v) : v), 2);
if (verify) {
  assert.equal(data, JSON.stringify(saved, null, 2));
  console.error("Verified", rows.length);
} else console.log(data);
