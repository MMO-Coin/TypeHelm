// Finalized public receipts only. Never store wallet keys, raw transactions or program logs.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getAddressDecoder, getBase58Encoder, isSignature } from "@solana/kit";
import { setTimeout as wait } from "node:timers/promises";

const endpoint = "https://api.mainnet-beta.solana.com";
const dir = new URL("../test/fixtures/transactions/", import.meta.url);
const program = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const budget = "ComputeBudget111111111111111111111111111111";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
type Pool = { pool: string; locked: string[]; tradeFeeMillionths: number };
const { routes, wsol, usdc }: { routes: Pool[]; wsol: string; usdc: string } = JSON.parse(readFileSync(new URL("mainnet-swap-routes.json", dir), "utf8"));
const disc = (s: string) => createHash("sha256").update(s).digest().subarray(0, 8);
const event = disc("event:SwapEvent"),
  swap = disc("global:swap_base_input");
const decode = (s: string) => Buffer.from(getBase58Encoder().encode(s));
type Ix = { programIdIndex: number; accounts: number[]; data: string };
type Balance = { accountIndex: number; mint: string; programId: string; uiTokenAmount: { amount: string } };
interface Receipt {
  slot: number;
  version: number | "legacy";
  transaction: { signatures: string[]; message: { accountKeys: string[]; instructions: Ix[] } };
  meta: {
    err: unknown;
    fee: number;
    computeUnitsConsumed: number;
    logMessages: string[];
    innerInstructions: { instructions: Ix[] }[];
    loadedAddresses?: { writable: string[]; readonly: string[] };
    preTokenBalances: Balance[];
    postTokenBalances: Balance[];
  };
}
async function rpc<T>(method: "getGenesisHash" | "getSignaturesForAddress" | "getTransaction", params: unknown[]): Promise<T> {
  for (let n = 0; n < 4; n++) {
    const r = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(18000),
    });
    if (r.status === 429 || r.status >= 500) {
      await wait(2500 * 2 ** n);
      continue;
    }
    if (!r.ok) throw new Error("Mainnet RPC HTTP " + r.status);
    const body = await r.json();
    if (body.error || body.id !== 1 || body.result == null) throw new Error("Missing " + method + " result");
    return body.result;
  }
  throw new Error("Public RPC unavailable");
}

function parse(tx: Receipt, pool: Pool, signature: string) {
  const { slot, meta, transaction, version } = tx;
  if (!meta || meta.err !== null || transaction.signatures[0] !== signature || !isSignature(signature) || !(version === "legacy" || version === 0)) return;
  const { fee, computeUnitsConsumed: units } = meta;
  if (!Number.isSafeInteger(slot) || slot <= 0 || !Number.isSafeInteger(fee) || !Number.isSafeInteger(units) || units < 1 || units > 1400000) return;
  const { accountKeys, instructions } = transaction.message;
  const keys = [...accountKeys, ...(meta.loadedAddresses?.writable ?? []), ...(meta.loadedAddresses?.readonly ?? [])];
  const id = (ix: Ix) => keys[ix.programIdIndex];
  const all = [...instructions, ...(meta.innerInstructions ?? []).flatMap((g) => g.instructions)];
  const matches = all.filter((ix) => id(ix) === program && keys[ix.accounts[3]!] === pool.pool);
  if (matches.length !== 1) return;
  const ix = matches[0]!,
    data = decode(ix.data);
  if (data.length !== 24 || !data.subarray(0, 8).equals(swap)) return;
  // Scope logs to the emitting program, including calls made by aggregators.
  const stack: string[] = [];
  const found: Buffer[] = [];
  for (const log of meta.logMessages ?? []) {
    const call = /^Program (\w+) invoke \[\d+\]$/.exec(log);
    if (call) stack.push(call[1]!);
    if (/^Program \w+ success$/.test(log)) stack.pop();
    if (stack.at(-1) !== program || !log.startsWith("Program data: ")) continue;
    const b = Buffer.from(log.slice(14), "base64");
    if (b.length === 170 && b.subarray(0, 8).equals(event) && getAddressDecoder().decode(b, 8) === pool.pool) found.push(b);
  }
  if (found.length !== 1) return;
  const b = found[0]!,
    u = (n: number) => b.readBigUInt64LE(n);
  const inputMint = getAddressDecoder().decode(b, 89),
    outputMint = getAddressDecoder().decode(b, 121);
  const zeroForOne = inputMint === wsol;
  if (b[88] !== 1 || u(72) || u(80) || u(161) || inputMint !== (zeroForOne ? wsol : usdc) || outputMint !== (zeroForOne ? usdc : wsol)) return;
  const amountIn = u(56),
    amountOut = u(64),
    tradeFee = u(153),
    minimum = data.readBigUInt64LE(16);
  if (
    !amountIn ||
    !amountOut ||
    minimum > amountOut ||
    data.readBigUInt64LE(8) !== amountIn ||
    tradeFee !== (amountIn * BigInt(pool.tradeFeeMillionths) + 999999n) / 1000000n
  )
    return;
  function vaultDelta(index: number, mint: string, vault: string) {
    const accountIndex = ix.accounts[index]!;
    if (keys[accountIndex] !== vault) return;
    const check = (r: Balance) => r.accountIndex === accountIndex && r.mint === mint && r.programId === token;
    const a = meta.preTokenBalances?.find(check),
      z = meta.postTokenBalances?.find(check);
    if (a && z) return BigInt(z.uiTokenAmount.amount) - BigInt(a.uiTokenAmount.amount);
  }
  if (vaultDelta(6, inputMint, pool.locked[zeroForOne ? 1 : 2]!) !== amountIn || vaultDelta(7, outputMint, pool.locked[zeroForOne ? 2 : 1]!) !== -amountOut)
    return;
  let unitLimit: number | null = null,
    price = 0n;
  for (const i of instructions.filter((x) => id(x) === budget)) {
    const bytes = decode(i.data);
    if (bytes[0] === 2 && bytes.length === 5) unitLimit = Math.min(bytes.readUInt32LE(1), 1400000);
    else if (bytes[0] === 3 && bytes.length === 9) price = bytes.readBigUInt64LE(1);
    else if (bytes[0] !== 1 && bytes[0] !== 4) return;
  }
  if ((unitLimit === null && price !== 0n) || (unitLimit !== null && unitLimit < units)) return;
  const signatures = transaction.signatures.length;
  if (BigInt(fee) !== 5000n * BigInt(signatures) + (BigInt(unitLimit ?? 0) * price + 999999n) / 1000000n) return;
  return {
    signature,
    slot,
    pool: pool.pool,
    inner: !instructions.includes(ix),
    zeroForOne,
    reserveIn: String(u(40)),
    reserveOut: String(u(48)),
    amountIn: String(amountIn),
    minimumOut: String(minimum),
    amountOut: String(amountOut),
    tradeFee: String(tradeFee),
    tradeFeeMillionths: pool.tradeFeeMillionths,
    signatures,
    fee,
    units,
    unitLimit,
    microLamportsPerCU: String(price),
  };
}

const genesis = await rpc<string>("getGenesisHash", []);
if (genesis !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("Expected Solana mainnet-beta");
const rows: NonNullable<ReturnType<typeof parse>>[] = [];
const verify = process.argv.includes("--verify");
const fixture = verify ? JSON.parse(readFileSync(new URL("mainnet-swap-replays.json", dir), "utf8")) : undefined;
const seen = new Set<string>();
for (const pool of routes) {
  const list: { signature: string; err?: unknown; pool?: string }[] = verify
    ? fixture.rows.filter((r: { pool: string }) => r.pool === pool.pool)
    : await rpc("getSignaturesForAddress", [pool.pool, { limit: 18, commitment: "finalized" }]);
  let n = 0;
  for (const item of list) {
    if (item.err || seen.has(item.signature)) continue;
    await wait(1250);
    const tx = await rpc<Receipt>("getTransaction", [item.signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 1 }]);
    const row = parse(tx, pool, item.signature);
    if (!row) continue;
    seen.add(row.signature);
    rows.push(row);
    if (!verify && ++n === 6) break;
  }
  console.error("Validated receipts", rows.length);
}
if (!rows.length) throw new Error("No supported swaps");
const result = { genesis, program, rows };
if (verify) {
  if (JSON.stringify(result) !== JSON.stringify(fixture)) throw new Error("Replay fixture mismatch");
  console.error("Verified", rows.length);
} else console.log(JSON.stringify(result, null, 2));
