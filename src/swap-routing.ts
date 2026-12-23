import { getCompiledTransactionMessageDecoder, type Address, type Instruction, type TokenBalance, type Transaction } from "@solana/kit";
import type { LookupSnapshot } from "./lookup-tables.js";

const WSOL = "So11111111111111111111111111111111111111112";
const programs = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const max = (1n << 64n) - 1n;

export interface SwapIntent {
  /** Owner of both existing trader token accounts. The fee payer may differ. */
  owner: Address;
  source: Address;
  destination: Address;
  inputMint: Address;
  outputMint: Address;
  /** Raw token base units, with no decimal scaling. */
  amountIn: bigint;
  minimumAmountOut: bigint;
  /** Required except for wrapped SOL. The rate is lamports per output base unit. */
  outputValue?: { lamports: bigint; units: bigint };
}

export interface SwapSimulation {
  preTokenBalances: readonly TokenBalance[] | null;
  postTokenBalances: readonly TokenBalance[] | null;
}

type SwapLeg = (amountIn: bigint, minimumAmountOut: bigint) => readonly Instruction[];

/** Build two ordered legs for one atomic swap. Each leg must enforce its minimum in the on-chain program. */
export function buildSplitSwap(
  { amountIn, minimumAmountOut }: Pick<SwapIntent, "amountIn" | "minimumAmountOut">,
  firstBps: number,
  first: SwapLeg,
  second: SwapLeg,
): Instruction[] {
  positive(amountIn);
  positive(minimumAmountOut);
  if (!Number.isInteger(firstBps) || firstBps < 1 || firstBps >= 10000) throw new RangeError("firstBps must be an integer from 1 to 9999");
  const input = (amountIn * BigInt(firstBps)) / 10000n;
  const floor = (minimumAmountOut * input) / amountIn;
  if (!input || !floor) throw new RangeError("Split would create an empty or unprotected swap leg");
  const a = first(input, floor);
  const b = second(amountIn - input, minimumAmountOut - floor);
  if (!a.length || !b.length) throw new Error("Both split swap legs require instructions");
  return [...a, ...b];
}

function positive(n: bigint) {
  if (typeof n !== "bigint" || n <= 0n || n > max) throw new RangeError("Expected a positive u64 swap amount or valuation");
  return n;
}

function tokenBalance(rows: readonly TokenBalance[] | null, index: number, mint: Address, owner: Address) {
  const matches = rows?.filter((row) => row.accountIndex === index);
  if (matches?.length !== 1) throw new Error("Missing or ambiguous simulated token balance");
  const row = matches[0]!;
  if (row.owner !== owner || row.mint !== mint || !row.programId || !programs.has(row.programId))
    throw new Error("Unexpected simulated token owner, mint or program");
  const raw = row.uiTokenAmount.amount;
  if (typeof raw !== "string" || !/^\d{1,20}$/.test(raw) || BigInt(raw) > max) throw new Error("Invalid simulated token amount");
  return { amount: BigInt(raw), program: row.programId };
}

// Reconstruct v0 runtime order from the exact message and the same lookup snapshot used at compilation.
function accountKeys(tx: Transaction, tables?: LookupSnapshot) {
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (message.version !== 0) throw new Error("Expected a v0 swap");
  const writable: Address[] = [],
    readonly: Address[] = [];
  for (const lookup of message.addressTableLookups ?? []) {
    const table = tables?.tables.find((t) => t.address === lookup.lookupTableAddress);
    const load = (indices: readonly number[], out: Address[]) => {
      for (const index of indices) {
        const key = table?.keys[index];
        if (!key) throw new Error("Unknown swap lookup address");
        out.push(key);
      }
    };
    load(lookup.writableIndexes, writable);
    load(lookup.readonlyIndexes, readonly);
  }
  return [...message.staticAccounts, ...writable, ...readonly];
}

export function prepareSwap(intent: SwapIntent) {
  const { owner, source, destination, inputMint, outputMint, amountIn, minimumAmountOut, outputValue } = intent;
  positive(amountIn);
  positive(minimumAmountOut);
  if (source === destination || inputMint === outputMint) throw new Error("Use distinct swap accounts and mints");
  if (outputMint !== WSOL && !outputValue) throw new Error("Supply outputValue for a non-WSOL output mint");
  const lamports = outputValue ? positive(outputValue.lamports) : 1n;
  const units = outputValue ? positive(outputValue.units) : 1n;
  if (outputMint === WSOL && lamports !== units) throw new Error("WSOL base units must be valued one to one");
  function check(tx: Transaction, tables: LookupSnapshot | undefined, value: SwapSimulation, bridges: readonly { mint: Address; account: Address }[] = []) {
    const keys = accountKeys(tx, tables);
    function change(address: Address, mint: Address) {
      const index = keys.indexOf(address);
      if (index < 0) throw new Error("Missing trader token account");
      const before = tokenBalance(value.preTokenBalances, index, mint, owner);
      const after = tokenBalance(value.postTokenBalances, index, mint, owner);
      if (before.program !== after.program) throw new Error("Simulated token program changed");
      return after.amount - before.amount;
    }
    if (change(source, inputMint) !== -amountIn) throw new Error("Simulated source debit differs from amountIn");
    for (const { mint, account } of bridges) {
      if (change(account, mint) < 0n) throw new Error("Swap would spend existing intermediate funds");
    }
    const output = change(destination, outputMint);
    if (output < minimumAmountOut) throw new Error("Simulated output below minimumAmountOut");
    return output;
  }
  return { check, lamports, units };
}
