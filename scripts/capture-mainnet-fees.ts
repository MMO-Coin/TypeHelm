// Read-only sample for offline fee replays. No wallet, signatures or user RPC configuration needed.
import { address, createSolanaRpc, getBase58Encoder, mainnet } from "@solana/kit";

const endpoint = "https://api.mainnet-beta.solana.com";
const rpc = createSolanaRpc(mainnet(endpoint));
const program = address("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
// Raydium WSOL/USDC pool, vaults and observation account in that order.
const pool = address("47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4");
const locked = [
  pool,
  address("9tAoQUNB1wKnBSUyc6ukg2pWbeofZJVHxur2UaRBZNZc"),
  address("BArWLNarRzS7N1GCwBjNgVnC4866c8oJNRqhb5axf6y4"),
  address("AwXcFysn5vntDyiGo9hXDhTMFSg2in7hxj8ED51oZgqo"),
];
const genesis = await rpc.getGenesisHash().send();
if (genesis !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d") throw new Error("Expected Solana mainnet-beta");
const accounts = await rpc.getMultipleAccounts(locked, { encoding: "base64", commitment: "finalized" }).send();
const [state, a, b, observation] = accounts.value;
if (state?.owner !== program || observation?.owner !== program || !a || !b) throw new Error("Missing or unexpected CP-Swap accounts");
const bytes = Buffer.from(state.data[0], "base64");
for (const key of locked.slice(1)) {
  if (!bytes.includes(Buffer.from(getBase58Encoder().encode(key)))) throw new Error("Pool account does not reference " + key);
}
for (const [vault, mint] of [
  [a, "So11111111111111111111111111111111111111112"],
  [b, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"],
] as const) {
  if (
    vault.owner !== "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" ||
    !Buffer.from(vault.data[0], "base64")
      .subarray(0, 32)
      .equals(Buffer.from(getBase58Encoder().encode(mint)))
  )
    throw new Error("Unexpected vault mint or token program");
}
const [slot, fees] = await Promise.all([rpc.getSlot({ commitment: "confirmed" }).send(), rpc.getRecentPrioritizationFees(locked).send()]);
const floors = fees.filter((f) => f.slot <= slot && slot - f.slot < 40n).sort((x, y) => Number(x.slot - y.slot));
if (floors.length < 5 || slot - floors.at(-1)!.slot > 10n) throw new Error("Insufficient recent fee data");
const entries = await rpc.getSignaturesForAddress(pool, { commitment: "finalized", limit: 40 }).send();
const landed = [];
for (const entry of entries.filter((e) => e.err === null).slice(0, 12)) {
  const tx = await rpc.getTransaction(entry.signature, { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 1 }).send();
  if (!tx || tx.meta?.err !== null || !tx.meta.logMessages?.includes("Program " + program + " success")) continue;
  const message = tx.transaction.message;
  let microLamportsPerCU: string | null = null;
  // Only decode an explicit v0 CU price. Total network fees and v1 bids are not CU prices.
  if (tx.version === 0) {
    for (const ix of message.instructions) {
      if (message.accountKeys[ix.programIdIndex] !== "ComputeBudget111111111111111111111111111111") continue;
      const data = Buffer.from(getBase58Encoder().encode(ix.data));
      if (data.length === 9 && data[0] === 3) microLamportsPerCU = data.readBigUInt64LE(1).toString();
    }
  }
  landed.push({ slot: Number(tx.slot), version: tx.version, feeLamports: tx.meta.fee.toString(), microLamportsPerCU });
  if (landed.length === 8) break;
}
if (!landed.length) throw new Error("No successful finalized CP-Swap transactions found");
console.log(
  JSON.stringify(
    {
      endpoint,
      genesis,
      program,
      locked,
      contextSlot: Number(slot),
      slotMinimums: floors.map((f) => [Number(f.slot), f.prioritizationFee.toString()]),
      landed,
    },
    null,
    2,
  ),
);
