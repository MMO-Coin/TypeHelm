// Read-only Raydium CP-Swap snapshot. Persist public pool economics and fee samples only.
import { address, createSolanaRpc, getAddressDecoder, mainnet, type Address } from "@solana/kit";
import { createHash } from "node:crypto";

const endpoint = "https://api.mainnet-beta.solana.com";
const rpc = createSolanaRpc(mainnet(endpoint));
const program = address("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
const token = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const wsol = address("So11111111111111111111111111111111111111112");
const usdc = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
// Fixed candidates from Raydium's public pools/info/mint listing, in discovery order.
const pools = [
  address("47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4"),
  address("7JuwJuNU88gurFnyWeiyGKbFmExMWcmRZntn9imEzdny"),
  address("fAjTnZ9QqJkUmrr8cXutkYhpVge2qqtSZNt9qKn7YC2"),
  address("GBnkXkgmdrziTdL8Hk8fYL1DsFcWMH16GPZL92Zh5dyJ"),
];
const genesis = await rpc.getGenesisHash().send();
if (genesis !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("Expected mainnet-beta");
const read = (ids: Address[]) => rpc.getMultipleAccounts(ids, { encoding: "base64", commitment: "confirmed" }).send();
type Account = Awaited<ReturnType<typeof read>>["value"][number];
const key = (data: Buffer, offset: number) => getAddressDecoder().decode(data, offset);
function decode(a: Account, owner: Address, kind?: string) {
  if (!a || a.executable || a.owner !== owner || a.data[1] !== "base64") throw new Error("Unexpected pool account owner or encoding");
  const data = Buffer.from(a.data[0], "base64");
  if (
    kind &&
    !data.subarray(0, 8).equals(
      createHash("sha256")
        .update("account:" + kind)
        .digest()
        .subarray(0, 8),
    )
  )
    throw new Error("Invalid " + kind);
  return data;
}
function keys(a: Account) {
  const data = decode(a, program, "PoolState");
  if (key(data, 168) !== wsol || key(data, 200) !== usdc || key(data, 232) !== token || key(data, 264) !== token || (data[329]! & 4) !== 0)
    throw new Error("Expected a swap-enabled WSOL/USDC pool");
  return [key(data, 8), key(data, 72), key(data, 104), key(data, 296)];
}
const discovered = await read(pools);
const ids = pools.flatMap((pool, i) => [pool, ...keys(discovered.value[i]!)]);
const snapshot = await read(ids);
const contextSlot = snapshot.context.slot;
async function sampleFees(locked: Address[]) {
  const observations = await rpc.getRecentPrioritizationFees(locked).send();
  const samples = observations.filter((f) => f.slot <= contextSlot && contextSlot - f.slot < 40n).sort((a, b) => Number(a.slot - b.slot));
  if (samples.length < 5 || contextSlot - samples.at(-1)!.slot > 10n) throw new Error("Incomplete fee window");
  return samples.map((f) => [Number(f.slot), String(f.prioritizationFee)]);
}
const routes = [];
for (const [i, pool] of pools.entries()) {
  const [state, config, left, right, observation] = snapshot.value.slice(5 * i, 5 * i + 5);
  const data = decode(state!, program, "PoolState");
  const refs = keys(state!);
  if (refs.some((key, j) => key !== ids[5 * i + 1 + j])) throw new Error("Pool references changed");
  const cfg = decode(config!, program, "AmmConfig");
  const obs = decode(observation!, program, "ObservationState");
  if (key(obs, 11) !== pool) throw new Error("Unexpected observation account");
  function reserve(a: Account, mint: Address, index: number) {
    const vault = decode(a, token);
    if (key(vault, 0) !== mint || vault[108] !== 1) throw new Error("Invalid vault mint or state");
    const value =
      vault.readBigUInt64LE(64) - data.readBigUInt64LE(341 + index * 8) - data.readBigUInt64LE(357 + index * 8) - data.readBigUInt64LE(397 + index * 8);
    if (value <= 0n) throw new Error("Empty reserve");
    return value.toString();
  }
  const locked = [pool, ...refs.slice(1)];
  const tradeFee = cfg.readBigUInt64LE(12);
  if (tradeFee >= 1000000n || data[390] !== 0) throw new Error("Unsupported trade fee or creator fee");
  routes.push({
    pool,
    locked,
    tradeFeeMillionths: Number(tradeFee),
    reserveWSOL: reserve(left!, wsol, 0),
    reserveUSDC: reserve(right!, usdc, 1),
    slotMinimums: await sampleFees(locked),
  });
}
const splitLocked = [...routes[0]!.locked, ...routes[2]!.locked];
const split = { locked: splitLocked, slotMinimums: await sampleFees(splitLocked) };
const blockTime = await rpc.getBlockTime(contextSlot).send();
console.log(
  JSON.stringify(
    { endpoint, genesis, program, wsol, usdc, contextSlot: Number(contextSlot), blockTime: blockTime === null ? null : Number(blockTime), routes, split },
    null,
    2,
  ),
);
