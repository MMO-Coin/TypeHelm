// Run after pnpm build. Only the public mint pair and public pool accounts leave this process.
import { address, createSolanaRpc, mainnet } from "@solana/kit";
import { discoverLiquidity } from "../dist/compute.js";

const rpc = createSolanaRpc(mainnet("https://api.mainnet-beta.solana.com"));
const usdc = address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const wsol = address("So11111111111111111111111111111111111111112");
const reverse = process.argv.includes("--reverse");
const pair = reverse ? { inputMint: wsol, outputMint: usdc } : { inputMint: usdc, outputMint: wsol };
const amountIn = reverse ? 10000000n : 1000000n;
const { contextSlot, pools, rejected, missing } = await discoverLiquidity(rpc, pair, { abortSignal: AbortSignal.timeout(30000) });
const quotes = pools.map(({ pool, dex, quote }) => ({ pool, dex, amountOut: quote(amountIn)?.toString() ?? null }));
console.log(JSON.stringify({ ...pair, contextSlot: String(contextSlot), amountIn: String(amountIn), quotes, missing, rejected }, null, 2));
if (!quotes.some((q) => q.amountOut !== null)) process.exitCode = 1;
