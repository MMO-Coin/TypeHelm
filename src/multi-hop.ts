import { isWritableRole, type Address } from "@solana/kit";
import { batchLayout, copyInstructions } from "./batch-layout.js";
import { prepareSwap, type SwapIntent } from "./swap-routing.js";
import type { DexVenue, SwapAllocation } from "./multi-dex.js";
import type { DiscoveredPool } from "./liquidity-discovery.js";
import type { TransactionRoute } from "./compute.js";
import { quoteDeadline, type PriceBounds } from "./swap-protection.js";

export interface IntermediateAccount {
  mint: Address;
  account: Address;
}
export interface HopOptions {
  /** Existing token accounts owned by the trader, one per permitted bridge mint. */
  intermediates: readonly IntermediateAccount[];
  maxHops?: 2 | 3;
  /** Reduce the guaranteed credit spent by the next hop. Defaults to zero. */
  bridgeMarginBps?: number;
}
export interface SwapHop extends SwapAllocation {
  inputMint: Address;
  outputMint: Address;
}
type Edge = { venue: DexVenue; source: Address; destination: Address };
type Step = { edge: Edge; hop: SwapHop };
const MAX = (1n << 64n) - 1n;

export function hopRoutes(payer: Address, pools: readonly (DiscoveredPool | DexVenue)[], intent: SwapIntent, options: HopOptions, bounds?: PriceBounds) {
  const { lamports, units } = prepareSwap(intent);
  const { intermediates, maxHops = 2, bridgeMarginBps = 0 } = options;
  if (!Number.isInteger(bridgeMarginBps) || bridgeMarginBps < 0 || bridgeMarginBps >= 10000) throw new RangeError("Invalid bridge margin");
  if (maxHops !== 2 && maxHops !== 3) throw new RangeError("Expected two or three hops");
  if (intermediates.length > 4 || !pools.length || pools.length > 24) throw new RangeError("Supply up to four bridge mints and one to 24 directed pools");
  const accounts = new Map<Address, Address>([
    [intent.inputMint, intent.source],
    [intent.outputMint, intent.destination],
  ]);
  for (const { mint, account } of intermediates) {
    if (accounts.has(mint) || [...accounts.values()].includes(account)) throw new Error("Repeated bridge mint or account");
    accounts.set(mint, account);
  }
  const ids = new Set<string>();
  const edges: Edge[] = pools.map((pool) => {
    const source = accounts.get(pool.inputMint),
      destination = accounts.get(pool.outputMint);
    if (!source || !destination || source === destination) throw new Error("Missing or invalid token account for pool");
    const venue = "bind" in pool ? pool.bind({ owner: intent.owner, source, destination }) : pool;
    const id = JSON.stringify([venue.id, venue.inputMint, venue.outputMint]);
    if (!venue.id?.trim() || ids.has(id) || venue.inputMint !== pool.inputMint || venue.outputMint !== pool.outputMint)
      throw new Error("Duplicate or invalid directed venue");
    ids.add(id);
    for (const n of [venue.validFromSlot ?? 0n, venue.expiresAtSlot, venue.additionalCostLamports ?? 0n, venue.inputStep ?? 1n, venue.maxInput ?? MAX]) {
      if (typeof n !== "bigint" || n < 0n || n > MAX) throw new RangeError("Invalid hop parameters");
    }
    if (venue.inputStep === 0n || venue.maxInput === 0n) throw new RangeError("Invalid hop limits");
    return { source, destination, venue };
  });
  const candidates: { steps: Step[]; cost: bigint; score: bigint }[] = [];
  const skipped: { id: string; reason: string }[] = [];
  function walk(mint: Address, input: bigint, path: Step[], cost: bigint) {
    for (const edge of edges) {
      const v = edge.venue;
      if (v.inputMint !== mint || v.outputMint === intent.inputMint || path.some((s) => s.hop.inputMint === v.outputMint || s.hop.venue === v.id)) continue;
      const final = v.outputMint === intent.outputMint;
      if ((!final && path.length + 1 === maxHops) || input > (v.maxInput ?? MAX) || input % (v.inputStep ?? 1n)) continue;
      const extra = cost + (v.additionalCostLamports ?? 0n);
      if (extra > MAX) continue;
      const out = v.quote(input);
      if (out === null || out === 0n) continue;
      if (typeof out !== "bigint" || out < 0n || out > MAX) throw new RangeError("Invalid hop quote");
      const min = final ? (bounds?.minimum(out) ?? intent.minimumAmountOut) : (out * BigInt(10000 - bridgeMarginBps)) / 10000n;
      if (!min || out < min) continue;
      const next = [
        ...path,
        { edge, hop: { venue: v.id, inputMint: mint, outputMint: v.outputMint, amountIn: input, minimumAmountOut: min, estimatedAmountOut: out } },
      ];
      if (final) candidates.push({ steps: next, cost: extra, score: out * lamports - extra * units });
      else walk(v.outputMint, min, next, extra);
    }
  }
  walk(intent.inputMint, intent.amountIn, [], 0n);
  candidates.sort((a, b) => (a.score > b.score ? -1 : a.score < b.score ? 1 : a.steps.length - b.steps.length));
  // Leave space for a cheaper direct path when the best gross quotes need multiple swaps.
  const shortlist = new Set(candidates.slice(0, 1));
  for (let n = 1; n <= maxHops; n++) {
    const best = candidates.find((c) => c.steps.length === n);
    if (best) shortlist.add(best);
  }
  const routes: TransactionRoute[] = [];
  const paths = new Map<string, SwapHop[]>();
  for (const { steps, cost } of new Set([...shortlist, ...candidates])) {
    if (routes.length === 8) break;
    const id = JSON.stringify(steps.map(({ hop }) => [hop.venue, hop.outputMint]));
    try {
      const groups = steps.map(({ edge: { venue, source, destination }, hop }) => {
        const [ix] = copyInstructions([venue.build(hop.amountIn, hop.minimumAmountOut)]);
        if (!ix || ix.programAddress !== venue.programAddress) throw new Error("Hop program mismatch");
        for (const account of [source, destination]) {
          if (!ix.accounts?.some((m) => m.address === account && isWritableRole(m.role))) throw new Error("Missing writable hop account");
        }
        return [ix];
      });
      const { instructions } = batchLayout(payer, groups);
      const venues = steps.map((s) => s.edge.venue);
      const validFromSlot = venues.reduce((n, v) => ((v.validFromSlot ?? 0n) > n ? v.validFromSlot! : n), 0n);
      const expiresAtSlot = quoteDeadline(venues, bounds);
      if (validFromSlot > expiresAtSlot) throw new Error("Disjoint quote lifetimes");
      routes.push({
        id,
        instructions,
        validFromSlot,
        expiresAtSlot,
        additionalCostLamports: cost,
        lookupTables: [...new Set(venues.flatMap((v) => v.lookupTables ?? []))],
        intermediateAccounts: steps.slice(1).map((s) => ({ mint: s.hop.inputMint, account: s.edge.source })),
      });
      paths.set(
        id,
        steps.map((s) => s.hop),
      );
    } catch (e) {
      skipped.push({ id, reason: e instanceof Error ? e.message : "Invalid hop" });
    }
  }
  if (!routes.length)
    throw new AggregateError(
      skipped.map((e) => new Error(e.reason)),
      "No viable swap paths",
    );
  return { routes, paths, skipped };
}
