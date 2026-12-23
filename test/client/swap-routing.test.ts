import { expect, it } from "vitest";
import {
  address,
  AccountRole,
  createSolanaRpcFromTransport,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getAddressDecoder,
  getAddressEncoder,
  type Address,
  type RpcTransport,
} from "@solana/kit";
import { planSwapRoute, buildSplitSwap, type SwapIntent, type TransactionRoute } from "../../src/compute.js";

const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const payer = key(1),
  owner = key(2),
  source = key(3),
  destination = key(4),
  inputMint = key(5),
  programAddress = key(6),
  table = key(7);
const outputMint = address("So11111111111111111111111111111111111111112");
const intent: SwapIntent = { owner, source, destination, inputMint, outputMint, amountIn: 100n, minimumAmountOut: 5000n };
const options = { maxPriorityFeeLamports: 5000n };

it("conserves input and minimum output across two atomic legs without rounding dust", () => {
  const parts: bigint[][] = [];
  const leg = (input: bigint, min: bigint) => {
    parts.push([input, min]);
    return [{ programAddress }];
  };
  const swap = { amountIn: 101n, minimumAmountOut: 301n };
  expect(buildSplitSwap(swap, 5000, leg, leg)).toHaveLength(2);
  expect(parts).toEqual([
    [50n, 149n],
    [51n, 152n],
  ]);
  for (const bps of [0, 1, 10000, 50.5]) expect(() => buildSplitSwap(swap, bps, leg, leg)).toThrow();
  expect(() => buildSplitSwap({ ...swap, minimumAmountOut: 1n }, 5000, leg, leg)).toThrow();
  expect(() => buildSplitSwap(swap, 5000, () => [], leg)).toThrow();
});
function candidate(id: string, n: number, extra = 0n): TransactionRoute {
  return {
    id,
    additionalCostLamports: extra,
    instructions: [
      {
        programAddress,
        data: new Uint8Array([n]),
        accounts: [
          { address: owner, role: AccountRole.READONLY_SIGNER },
          { address: source, role: AccountRole.WRITABLE },
          { address: destination, role: AccountRole.WRITABLE },
        ],
      },
    ],
  };
}
type Row = { accountIndex: number; mint: Address; owner: Address; programId: Address; uiTokenAmount: { amount: string } };
function fixture(mutate?: (before: Row[], after: Row[], index: number, bridgeIndex: number) => void) {
  const transport = async ({ payload }: Parameters<RpcTransport>[0]) => {
    const { id, method, params } = payload as { id: string; method: string; params: unknown[] };
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const context = { slot: 90 };
    if (method === "getLatestBlockhash") return reply({ context, value: { blockhash: key(9), lastValidBlockHeight: 1000 } });
    if (method === "getSlot") return reply(90);
    if (method === "getRecentPrioritizationFees") return reply(Array.from({ length: 10 }, (_, i) => ({ slot: 90 - i, prioritizationFee: 0 })));
    if (method === "getMultipleAccounts") {
      const data = Buffer.alloc(120);
      data.writeUInt32LE(1);
      data.writeBigUInt64LE((1n << 64n) - 1n, 4);
      data.writeBigUInt64LE(80n, 12);
      data.set(getAddressEncoder().encode(destination), 56);
      data.set(getAddressEncoder().encode(source), 88);
      return reply({
        context,
        value: [{ owner: "AddressLookupTab1e1111111111111111111111111", executable: false, data: [data.toString("base64"), "base64"], lamports: 2000000 }],
      });
    }
    if (method !== "simulateTransaction") throw new Error("Unexpected call " + method);
    const tx = getTransactionDecoder().decode(Buffer.from(String(params[0]), "base64"));
    const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (msg.version !== 0) throw new Error("Expected v0");
    const ix = msg.instructions.find((i) => msg.staticAccounts[i.programAddressIndex] === programAddress)!;
    const index = ix.data![0]!;
    // Read the account indexes from the compiled instruction, independently of the router.
    const row = (pos: number, mint: Address, amount: bigint): Row => ({
      accountIndex: ix.accountIndices![pos]!,
      mint,
      owner,
      programId: address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
      uiTokenAmount: { amount: amount.toString() },
    });
    const start = 10_000_000_000_000_000n;
    const before = [row(1, inputMint, start), row(2, outputMint, start)];
    const after = [row(1, inputMint, start - 100n), row(2, outputMint, start + 20_000n + BigInt(index))];
    mutate?.(before, after, index, ix.accountIndices![3] ?? -1);
    return reply({ context, value: { err: null, fee: 10000, unitsConsumed: 20000, preTokenBalances: before, postTokenBalances: after.reverse() } });
  };
  return createSolanaRpcFromTransport(transport as RpcTransport);
}

it("selects the best simulated credit after fees, including lookup keys and a separate payer", async () => {
  const routes = [candidate("a", 1), { ...candidate("b", 3, 1n), lookupTables: [table] }, candidate("c", 5, 8n)];
  const result = await planSwapRoute(fixture(), payer, routes, intent, options);
  expect(result.selected).toMatchObject({ id: "b", amountOut: 20003n, netOutputLamports: 10002n });
  expect(result.plan.lookup?.loadedAccounts).toBe(2);
  expect(result.quotes.map((q) => q.id)).toEqual(["b", "a", "c"]);
});

it("rejects missing, duplicated, malformed or unrelated balances and unexpected debits", async () => {
  for (const mutate of [
    (a: Row[]) => a.pop(),
    (a: Row[]) => a.push(a[0]!),
    (a: Row[]) => (a[0]!.owner = payer),
    (a: Row[]) => (a[0]!.mint = outputMint),
    (a: Row[]) => (a[1]!.programId = programAddress),
    (a: Row[]) => (a[1]!.uiTokenAmount.amount = "1e10"),
    (a: Row[]) => (a[1]!.uiTokenAmount.amount = "18446744073709551616"),
    (a: Row[]) => (a[0]!.uiTokenAmount.amount = "10000000000000001"),
  ]) {
    await expect(planSwapRoute(fixture(mutate), payer, [candidate("bad", 1)], intent, options)).rejects.toThrow(/No eligible/);
  }
});

it("rejects a path that spends an existing bridge balance even when its final output wins", async () => {
  const bridge = key(80),
    mint = key(81);
  const via = candidate("via", 8);
  const ix = via.instructions[0]!;
  const path = {
    ...via,
    instructions: [{ ...ix, accounts: [...ix.accounts!, { address: bridge, role: AccountRole.WRITABLE }] }],
    intermediateAccounts: [{ account: bridge, mint }],
  };
  const rpc = fixture((before, after, index, bridgeIndex) => {
    if (index !== 8) return;
    const row = { ...before[0]!, accountIndex: bridgeIndex, mint };
    before.push({ ...row, uiTokenAmount: { amount: "500" } });
    after.push({ ...row, uiTokenAmount: { amount: "499" } });
  });
  const result = await planSwapRoute(rpc, payer, [candidate("direct", 1), path], intent, options);
  expect(result.selected.id).toBe("direct");
  expect(result.rejected[0]!.reason).toMatch(/existing intermediate/);
});

it("rejects routes when the RPC predates their liquidity snapshot", async () => {
  const result = await planSwapRoute(
    fixture(),
    payer,
    [
      { ...candidate("future", 10), validFromSlot: 91n },
      { ...candidate("current", 2), validFromSlot: 90n },
    ],
    intent,
    options,
  );
  expect(result.selected.id).toBe("current");
  expect(result.rejected).toEqual([{ id: "future", reason: "RPC predates liquidity snapshot" }]);
});

it("enforces the minimum and isolates the failing candidate", async () => {
  const result = await planSwapRoute(fixture(), payer, [candidate("short", 1), candidate("ok", 2)], { ...intent, minimumAmountOut: 20002n }, options);
  expect(result.selected.id).toBe("ok");
  expect(result.rejected).toEqual([{ id: "short", reason: expect.stringMatching(/minimumAmountOut/) }]);
});

it("requires explicit valuations outside WSOL and compares fractional lamports before rounding", async () => {
  const nonNative = { ...intent, outputMint: key(10) };
  const routes = [candidate("a", 1), candidate("b", 2)];
  await expect(planSwapRoute(fixture(), payer, routes, nonNative, options)).rejects.toThrow(/outputValue/);
  const rpc = fixture((pre, post) => {
    pre[1]!.mint = post[1]!.mint = nonNative.outputMint;
  });
  const result = await planSwapRoute(rpc, payer, routes, { ...nonNative, outputValue: { lamports: 1n, units: 10n } }, options);
  expect(result.quotes[0]!.netOutputLamports).toBe(result.quotes[1]!.netOutputLamports);
  expect(result.selected.id).toBe("b");
  await expect(planSwapRoute(rpc, payer, routes, { ...intent, outputValue: { lamports: 2n, units: 1n } }, options)).rejects.toThrow(/one to one/);
  await expect(planSwapRoute(rpc, payer, routes, { ...intent, amountIn: 0n }, options)).rejects.toThrow(/positive/);
});
