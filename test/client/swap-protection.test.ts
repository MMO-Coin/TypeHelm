import { AccountRole, address, getAddressDecoder, getAddressEncoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";
import { it, expect, vi, afterEach } from "vitest";
import { getBase64EncodedWireTransaction, generateKeyPairSigner, signTransaction, signatureBytes, getSignatureFromTransaction } from "@solana/kit";
import { planPrivateSwap, readJitoTipFloor, estimateJitoTip, getJitoBundleStatus, type PrivateSwapOptions } from "../../src/compute.js";
import { JITO_TIP_ACCOUNTS } from "../../src/jito.js";
import { JitoLandingTracker, planAdaptiveSwap } from "../../src/compute.js";
import { getSwapStatus, submitSwapWithRetry } from "../../src/compute.js";
import { replaySwapCost, priorityFeeLamports } from "../../src/compute.js";
import { evaluateJitoLanding, planSmartSwap, readJitoLandings, type JitoObservation, type SmartSwapOptions } from "../../src/compute.js";
import { JITO_DONT_FRONT, estimateSlippage, planProtectedSwap, planMultiDexSwap, type ProtectedSwapOptions, type DexVenue } from "../../src/compute.js";
import { BUDGET } from "../../src/batch-layout.js";

const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const owner = key(1),
  source = key(2),
  destination = key(3),
  inputMint = key(4),
  outputMint = address("So11111111111111111111111111111111111111112");
const bridge = key(7),
  bridgeMint = key(8),
  table = key(9);
const intent = { owner, source, destination, inputMint, outputMint, amountIn: 10000n, minimumAmountOut: 800000n };
const policy: ProtectedSwapOptions = {
  quotes: [
    { slot: 98n, amountOut: 1001000n },
    { slot: 99n, amountOut: 1000500n },
    { slot: 100n, amountOut: 1000000n },
  ],
  maxSlippageBps: 30,
  maxPriorityFeeLamports: 500n,
};

function venue(n: number, opts: Partial<DexVenue> = {}): DexVenue {
  const programAddress = key(20 + n);
  return {
    id: "v" + n,
    programAddress,
    inputMint,
    outputMint,
    validFromSlot: 100n,
    expiresAtSlot: 120n,
    quote: (x) => x * 100n,
    build: (amount, min) => {
      const data = Buffer.alloc(16);
      data.writeBigUInt64LE(amount);
      data.writeBigUInt64LE(min, 8);
      return {
        programAddress,
        accounts: [opts.inputMint === bridgeMint ? bridge : source, opts.outputMint === bridgeMint ? bridge : destination].map((address) => ({
          address,
          role: AccountRole.WRITABLE,
        })),
        data,
      };
    },
    ...opts,
  };
}
function fixture() {
  const state = {
    height: 500n,
    slot: 100n,
    bank: 100n,
    fee: 5000n as bigint | null,
    consumed: 10000n,
    credit: 1000000n,
    mid: 100n,
    err: null as unknown,
    wire: [] as string[],
    prices: 0,
    hashes: 0,
    includeRecipients: false,
    genesis: mainnet,
  };
  const reply = <T>(value: T) => ({ send: async () => value });
  const rpc = {
    getGenesisHash: () => reply(state.genesis),
    getLatestBlockhash: () => {
      state.hashes++;
      return reply({ context: { slot: state.bank }, value: { blockhash: key(99), lastValidBlockHeight: 650n } });
    },
    getSlot: () => reply(state.slot),
    getBlockHeight: () => reply(state.height),
    getRecentPrioritizationFees: () => {
      state.prices++;
      return reply(Array.from({ length: 15 }, (_, i) => ({ slot: state.bank - BigInt(i), prioritizationFee: 0n })));
    },
    getMultipleAccounts: () => {
      const data = Buffer.alloc(120 + (state.includeRecipients ? 256 : 0));
      if (state.includeRecipients) JITO_TIP_ACCOUNTS.forEach((k, i) => data.set(getAddressEncoder().encode(k), 120 + i * 32));
      data.writeUInt32LE(1);
      data.writeBigUInt64LE((1n << 64n) - 1n, 4);
      data.writeBigUInt64LE(80n, 12);
      data.set(getAddressEncoder().encode(source), 56);
      data.set(getAddressEncoder().encode(destination), 88);
      return reply({
        context: { slot: state.bank },
        value: [{ owner: "AddressLookupTab1e1111111111111111111111111", lamports: 10000000n, executable: false, data: [data.toString("base64"), "base64"] }],
      });
    },
    getFeeForMessage: () => reply({ context: { slot: state.slot }, value: 5000n }),
    simulateTransaction: (wire: string) => {
      state.wire.push(wire);
      const msg = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(Buffer.from(wire, "base64")).messageBytes);
      if (msg.version !== 0) throw new Error("Expected v0");
      const keys = [...msg.staticAccounts, ...(msg.addressTableLookups ?? []).flatMap((l) => l.writableIndexes.map((i) => [source, destination][i]!))];
      const row = (accountIndex: number, mint: string, n: bigint) => ({
        accountIndex,
        mint,
        owner,
        programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        uiTokenAmount: { amount: String(n) },
      });
      const balances = (after: boolean) =>
        keys.flatMap((k, i) =>
          k === source
            ? [row(i, inputMint, after ? 0n : 10000n)]
            : k === destination
              ? [row(i, outputMint, after ? state.credit : 0n)]
              : k === bridge
                ? [row(i, bridgeMint, after ? state.mid : 100n)]
                : [],
        );
      return reply({
        context: { slot: state.bank },
        value: { err: state.err, fee: state.fee, unitsConsumed: state.consumed, preTokenBalances: balances(false), postTokenBalances: balances(true) },
      });
    },
  } as unknown as Parameters<typeof planPrivateSwap>[0];
  const plan = (opts: Partial<ProtectedSwapOptions> = {}, venues = [venue(1)]) =>
    planProtectedSwap(rpc, owner, { kind: "split", venues }, intent, { ...policy, ...opts });
  return { state, rpc, plan };
}

it("enforces the spot floor in split instructions, simulation and protected preflight", async () => {
  const { plan, state, rpc } = fixture();
  const priceImpact = { spotAmountOut: 1000000n, maxImpactBps: 2 };
  const r = await plan({ priceImpact }, [venue(1, { maxInput: 4000n }), venue(2, { maxInput: 6000n })]);
  expect(r.protection.minimumAmountOut).toBe(999800n);
  expect(r.legs.reduce((n, l) => n + l.minimumAmountOut, 0n)).toBe(999800n);
  expect(r.priceImpact?.impactBps).toBe(0);
  state.credit = 999799n;
  await expect(r.preflight()).rejects.toThrow(/minimum/);
  state.credit = 999800n;
  expect((await r.preflight()).amountOut).toBe(999800n);
  const direct = () => planMultiDexSwap(rpc, owner, [venue(1)], intent, { maxPriorityFeeLamports: 500n, priceImpact });
  const m = await direct();
  expect(m.selected.priceImpact?.impactBps).toBe(2);
  expect(m.selected.allocations[0]!.minimumAmountOut).toBe(999800n);
  state.credit = 999799n;
  await expect(direct()).rejects.toThrow();
});

it("limits adverse moves, rounds losses down and never lowers the caller's floor", () => {
  expect(estimateSlippage(intent, policy)).toMatchObject({ observedBps: 5, toleranceBps: 10, minimumAmountOut: 999000n });
  expect(estimateSlippage(intent, { ...policy, maxSlippageBps: 2 }).minimumAmountOut).toBe(999800n);
  expect(estimateSlippage(intent, policy, 1100000n).minimumAmountOut).toBe(1098900n);
  expect(estimateSlippage({ ...intent, minimumAmountOut: 999500n }, policy).minimumAmountOut).toBe(999500n);
  expect(
    estimateSlippage({ ...intent, outputMint: key(60), outputValue: { lamports: 3n, units: 2n } }, { ...policy, maxSlippageLamports: 10n }).minimumAmountOut,
  ).toBe(999994n);
  const dust = { ...intent, minimumAmountOut: 1n };
  expect(estimateSlippage(dust, { ...policy, quotes: [{ slot: 1n, amountOut: 1n }] }).minimumAmountOut).toBe(1n);
  const max = (1n << 64n) - 1n;
  expect(estimateSlippage(intent, { ...policy, quotes: [{ slot: 1n, amountOut: max }], maxSlippageBps: 0 }).minimumAmountOut).toBe(max);
});

it("uses only downside moves and rejects stale windows and malformed limits", () => {
  const quotes = Array.from({ length: 11 }, (_, i) => ({ slot: BigInt(i), amountOut: i === 1 ? 1n : 1000000n }));
  expect(estimateSlippage(intent, { ...policy, quotes }).observedBps).toBe(0);
  expect(estimateSlippage(intent, { ...policy, quotes: quotes.slice(0, 3) }).toleranceBps).toBe(30);
  for (const bad of [[], [quotes[1]!, quotes[1]!], [quotes[0]!, { slot: 65n, amountOut: 1n }], [{ slot: 1n, amountOut: 0n }]]) {
    expect(() => estimateSlippage(intent, { ...policy, quotes: bad })).toThrow();
  }
  for (const cap of [-1, 1.5, 10000]) expect(() => estimateSlippage(intent, { ...policy, maxSlippageBps: cap })).toThrow();
});

it("places one read-only marker in both simulations, preserves ALT lookups and replays immutable message bytes", async () => {
  const { state, plan } = fixture();
  state.fee = null;
  const result = await plan({}, [venue(1, { lookupTables: [table] })]);
  expect(result.plan.lookup?.loadedAccounts).toBe(2);
  expect(result.plan.instructions[0]!.accounts).toHaveLength(2);
  const budget = result.plan.instructions.find((ix) => ix.programAddress === BUDGET)!;
  expect(budget.accounts).toEqual([{ address: JITO_DONT_FRONT, role: AccountRole.READONLY }]);
  expect(state.wire).toHaveLength(2);
  for (const wire of state.wire) {
    const msg = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(Buffer.from(wire, "base64")).messageBytes);
    if (msg.version !== 0) throw new Error("Expected v0");
    const marker = msg.staticAccounts.indexOf(JITO_DONT_FRONT);
    expect(marker).toBeGreaterThanOrEqual(msg.staticAccounts.length - msg.header.numReadonlyNonSignerAccounts);
    expect(msg.instructions.filter((ix) => ix.accountIndices?.includes(marker))).toHaveLength(1);
  }
  const first = await result.preflight();
  expect(state.wire[2]).toBe(state.wire[1]);
  expect(first.amountOut).toBe(1000000n);
  (first.transaction.messageBytes as unknown as Uint8Array)[0] = 0;
  (result.plan.instructions[0]!.data as Uint8Array)[0] = 0;
  const again = await result.preflight();
  expect(state.wire[3]).toBe(state.wire[1]);
  expect(again.transaction.messageBytes[0]).toBe(128);
});

it("allows explicit marker opt-out and leaves ordinary planner messages unchanged", async () => {
  const { rpc, plan } = fixture();
  const ordinary = await planMultiDexSwap(rpc, owner, [venue(1)], intent, policy);
  const unmarked = await plan({ jitoDontFront: false });
  const marked = await plan();
  expect(ordinary.plan.wireBytes).toBe(unmarked.plan.wireBytes);
  expect(marked.plan.wireBytes - unmarked.plan.wireBytes).toBe(33);
  expect(ordinary.selected.allocations[0]!.minimumAmountOut).toBe(intent.minimumAmountOut);
  expect(marked.legs[0]!.minimumAmountOut).toBe(999000n);
  const conflict = venue(3, {
    build: (a, m) => ({ ...venue(3).build(a, m), accounts: [...venue(3).build(a, m).accounts!, { address: JITO_DONT_FRONT, role: AccountRole.WRITABLE }] }),
  });
  await expect(plan({}, [conflict])).rejects.toThrow(/Conflicting/);
});

it("enforces an aggregate split minimum and isolates a path below its own protected estimate", async () => {
  const { plan } = fixture();
  const split = await plan({}, [venue(1, { maxInput: 4000n }), venue(2, { maxInput: 6000n })]);
  expect(split.legs).toHaveLength(2);
  expect(split.legs.reduce((n, l) => n + l.minimumAmountOut, 0n)).toBe(999000n);
  const result = await plan({}, [venue(1, { quote: (x) => x * 110n }), venue(2)]);
  expect(result.legs[0]!.venue).toBe("v2");
  expect(result.rejected.some((r) => r.reason.includes("protected route"))).toBe(true);
});

it("blocks nearly expired quotes, stale snapshots and post-simulation slot drift", async () => {
  const { plan, state } = fixture();
  await expect(plan({ maxQuoteAgeSlots: 1, minRemainingSlots: 2 })).rejects.toThrow(/minRemainingSlots/);
  await expect(plan({}, [venue(1, { validFromSlot: 91n })])).rejects.toThrow(/eligible/);
  expect(state.wire).toHaveLength(0);
  state.slot = 103n;
  await expect(plan({}, [venue(1, { expiresAtSlot: 104n })])).rejects.toThrow(/eligible/);
  state.slot = 105n;
  await expect(plan()).rejects.toThrow(/drift/i);
});

it("checks price, fee, compute, expiry, height, cancellation and program errors again before signing", async () => {
  const { plan, state } = fixture();
  const result = await plan();
  state.credit = 998999n;
  await expect(result.preflight()).rejects.toThrow(/minimum/);
  state.credit = 999000n;
  state.fee = 5001n;
  await expect(result.preflight()).rejects.toThrow(/fee/);
  state.fee = 5000n;
  state.consumed = 11001n;
  await expect(result.preflight()).rejects.toThrow(/compute/);
  state.consumed = 10000n;
  state.height = 641n;
  await expect(result.preflight()).rejects.toThrow(/Blockhash/);
  state.height = 640n;
  state.slot = 106n;
  expect((await result.preflight()).amountOut).toBe(999000n);
  state.slot = 107n;
  await expect(result.preflight()).rejects.toThrow(/expiry/);
  state.slot = 100n;
  state.err = "InstructionError";
  await expect(result.preflight()).rejects.toThrow(/simulation failed/);
  await expect(result.preflight(AbortSignal.abort())).rejects.toThrow(/abort/i);
});

it("protects only the final mint floor and checks the intermediate account again", async () => {
  const { rpc, state } = fixture();
  const result = await planProtectedSwap(
    rpc,
    owner,
    {
      kind: "path",
      pools: [venue(1, { outputMint: bridgeMint, quote: (x) => x * 2n }), venue(2, { inputMint: bridgeMint, quote: (x) => x * 50n })],
      intermediates: [{ mint: bridgeMint, account: bridge }],
    },
    intent,
    policy,
  );
  expect(result.legs.map((l) => l.minimumAmountOut)).toEqual([20000n, 999000n]);
  state.mid = 99n;
  await expect(result.preflight()).rejects.toThrow(/intermediate/);
});

const mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const bundleId = "ab".repeat(32);
const floor = () => ({ timestampMs: Date.now(), lamports: { 25: 800n, 50: 3000n, 75: 5000n, 95: 15000n, 99: 30000n } });
function mockEngine(result: unknown) {
  const post = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ jsonrpc: "2.0", id: 1, result }));
  vi.stubGlobal("fetch", post);
  return post;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function privateFixture() {
  const { rpc, state } = fixture();
  const signer = await generateKeyPairSigner();
  const plan = (opts: Partial<PrivateSwapOptions> = {}, venues = [venue(1)]) =>
    planPrivateSwap(rpc, signer, { kind: "split", venues }, intent, {
      ...policy,
      cluster: "mainnet",
      tipFloor: floor(),
      maxTipLamports: 2500n,
      maxTotalCostLamports: 9000n,
      ...opts,
    });
  const result = await plan();
  const { transaction } = await result.preflight();
  const signed = await signTransaction([signer.keyPair], transaction);
  return { plan, signer, result, transaction, signed, state };
}
it("reads SOL percentiles, rounds fractional lamports up and bounds both minimum and maximum tips", async () => {
  const row = {
    time: new Date().toISOString(),
    landed_tips_25th_percentile: 0.0000008,
    landed_tips_50th_percentile: 0.0000010011,
    landed_tips_75th_percentile: 6.001000000000001e-6,
    landed_tips_95th_percentile: 1e-5,
    landed_tips_99th_percentile: 0.001,
  };
  const fetch = vi.fn(async () => Response.json([row]));
  vi.stubGlobal("fetch", fetch);
  const tipFloor = await readJitoTipFloor();
  expect(fetch).toHaveBeenCalledWith("https://bundles.jito.wtf/api/v1/bundles/tip_floor", expect.objectContaining({ redirect: "error" }));
  expect(tipFloor.lamports).toEqual({ 25: 800n, 50: 1002n, 75: 6001n, 95: 10000n, 99: 1000000n });
  const policy = { tipFloor, maxTipLamports: 1500n };
  expect(estimateJitoTip(policy).lamports).toBe(1000n);
  expect(estimateJitoTip({ ...policy, tipPercentile: 75 })).toMatchObject({ lamports: 1500n, targetLamports: 6001n, capped: true });
  expect(() => estimateJitoTip({ ...policy, maxTipLamports: 999n })).toThrow(/maxTip/);
  row.landed_tips_75th_percentile = 0;
  await expect(readJitoTipFloor()).rejects.toThrow(/distribution/);
  row.time = "invalid";
  await expect(readJitoTipFloor()).rejects.toThrow(/timestamp/);
});
it("uses no priority bid, includes one capped tip in total cost and keeps the recipient outside lookup tables", async () => {
  const { state, plan } = await privateFixture();
  state.includeRecipients = true;
  const r = await plan({ tipPercentile: 50 }, [venue(1, { lookupTables: [table], additionalCostLamports: 200n })]);
  expect(state.prices).toBe(0);
  expect(r.tip.lamports).toBe(2500n);
  expect(r.selected).toMatchObject({ priorityFeeLamports: 0n, transactionFeeLamports: 5000n, totalCostLamports: 7700n, netOutputLamports: 992300n });
  expect(r.plan.lookup?.loadedAccounts).toBe(2);
  const msg = getCompiledTransactionMessageDecoder().decode((await r.preflight()).transaction.messageBytes);
  expect(msg.staticAccounts).toContain(r.tip.account);
  expect(msg.staticAccounts).toContain(JITO_DONT_FRONT);
  expect(r.plan.instructions.filter((x) => x.programAddress === "11111111111111111111111111111111")).toHaveLength(1);
  await expect(plan({ maxTotalCostLamports: 5999n })).rejects.toThrow(/eligible/);
  await expect(plan({ maxTransactionFeeLamports: 4999n })).rejects.toThrow(/eligible/);
  await expect(plan({ tipFloor: { ...floor(), timestampMs: Date.now() - 121000 } })).rejects.toThrow(/Stale/);
  await expect(
    plan({}, [
      venue(1, {
        build: (x, m) => ({ ...venue(1).build(x, m), accounts: [...venue(1).build(x, m).accounts!, { address: r.tip.account, role: AccountRole.WRITABLE }] }),
      }),
    ]),
  ).rejects.toThrow(/eligible/);
});
it("charges one tip for a whole split or multi-hop path and still checks the bridge balance", async () => {
  const { plan } = await privateFixture();
  const split = await plan({}, [venue(1, { maxInput: 4000n }), venue(2, { maxInput: 6000n })]);
  expect(split.legs).toHaveLength(2);
  const { rpc, state } = fixture();
  const path = await planPrivateSwap(
    rpc,
    owner,
    {
      kind: "path",
      pools: [venue(1, { outputMint: bridgeMint, quote: (x) => x * 2n }), venue(2, { inputMint: bridgeMint, quote: (x) => x * 50n })],
      intermediates: [{ mint: bridgeMint, account: bridge }],
    },
    intent,
    { ...policy, cluster: "mainnet", maxTotalCostLamports: 6000n, maxTipLamports: 1000n, tipFloor: floor() },
  );
  for (const r of [split, path]) {
    expect(r.legs).toHaveLength(2);
    expect(r.selected.totalCostLamports).toBe(6000n);
    expect(r.plan.instructions.filter((ix) => ix.accounts?.some((a) => a.address === r.tip.account))).toHaveLength(1);
  }
  state.mid = 99n;
  await expect(path.preflight()).rejects.toThrow(/intermediate/);
});
it("sends the exact wallet transaction once in a base64 bundle and checks the returned receipt", async () => {
  const engine = mockEngine(bundleId);
  const { result, signed, state } = await privateFixture();
  expect(engine).not.toHaveBeenCalled();
  const [a, b] = await Promise.allSettled([result.submit(signed), result.submit(signed)]);
  expect([a, b].filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const receipt = a.status === "fulfilled" ? a.value : b.status === "fulfilled" ? b.value : null;
  expect(receipt?.bundleId).toBe(bundleId);
  expect(engine).toHaveBeenCalledTimes(1);
  const [url, init] = engine.mock.calls[0]!;
  expect(url).toBe("https://mainnet.block-engine.jito.wtf/api/v1/bundles");
  expect(init).toMatchObject({ redirect: "error", credentials: "omit", method: "POST" });
  const wire = getBase64EncodedWireTransaction(signed);
  expect(JSON.parse(String(init.body))).toEqual({ jsonrpc: "2.0", id: 1, method: "sendBundle", params: [[wire], { encoding: "base64" }] });
  expect(state.wire).not.toContain(wire);
  const status = { bundle_id: bundleId, transactions: [receipt!.signature], slot: 150, confirmation_status: "confirmed", err: { Ok: null } };
  const query = mockEngine({ value: [status] });
  expect(await getJitoBundleStatus(receipt!)).toEqual({ slot: 150n, status: "confirmed" });
  expect(JSON.parse(String(query.mock.calls[0]![1].body))).toMatchObject({ method: "getBundleStatuses", params: [[bundleId]] });
  mockEngine({ value: [null] });
  expect(await getJitoBundleStatus(receipt!)).toBeNull();
  mockEngine({ value: [{ ...status, transactions: [] }] });
  await expect(getJitoBundleStatus(receipt!)).rejects.toThrow(/match/);
  mockEngine({ value: [{ ...status, err: { Err: "failed" } }] });
  await expect(getJitoBundleStatus(receipt!)).rejects.toThrow(/failed/);
});
it("prevents submission after wallet mutation, invalid signatures, expiry, wrong cluster or user cancellation", async () => {
  const engine = mockEngine(bundleId);
  const { result, transaction, signed, state, signer } = await privateFixture();
  await expect(result.submit(transaction)).rejects.toThrow();
  const invalid = { ...signed, signatures: { [signer.address]: signatureBytes(new Uint8Array(64).fill(1)) } };
  await expect(result.submit(invalid)).rejects.toThrow(/signature/i);
  const other = Uint8Array.from(signed.messageBytes);
  other[other.length - 1] ^= 1;
  await expect(result.submit({ ...signed, messageBytes: other as unknown as typeof signed.messageBytes })).rejects.toThrow(/changed/);
  await expect(result.submit(signed, AbortSignal.abort())).rejects.toThrow(/abort/i);
  state.genesis = "devnet";
  await expect(result.submit(signed)).rejects.toThrow(/mainnet/);
  state.genesis = mainnet;
  state.slot = 108n;
  await expect(result.submit(signed)).rejects.toThrow(/expiry/);
  state.slot = 100n;
  vi.spyOn(Date, "now").mockReturnValue(result.tip.timestampMs + 120001);
  await expect(result.submit(signed)).rejects.toThrow(/Stale/);
  expect(engine).not.toHaveBeenCalled();
});
it.each(["timeout", "malformed", "rate-limit"])("never retries or exposes the signed wire after %s", async (mode) => {
  const engine = mockEngine("not-a-bundle");
  if (mode === "timeout") engine.mockRejectedValueOnce(new Error("untrusted RPC text"));
  if (mode === "rate-limit") engine.mockResolvedValueOnce(new Response(null, { status: 429 }));
  const { result, signed } = await privateFixture();
  await expect(result.submit(signed)).rejects.toMatchObject({ signature: getSignatureFromTransaction(signed), message: expect.stringMatching(/unconfirmed/) });
  await expect(result.submit(signed)).rejects.toThrow(/already attempted/);
  expect(engine).toHaveBeenCalledTimes(1);
});

function observation(i: number, outcome: JitoObservation["outcome"], percentile: 25 | 50 = 25): JitoObservation {
  return {
    bundleId: i.toString(16).padStart(64, "0"),
    submittedAtMs: Date.now() - 1000,
    tip: { percentile, lamports: percentile === 25 ? 1000n : 3000n, capped: false },
    outcome,
  };
}
function smartFixture() {
  const { rpc, state } = fixture();
  const plan = (overrides: Partial<SmartSwapOptions> = {}, venues = [venue(1)]) =>
    planSmartSwap(rpc, owner, { kind: "split", venues }, intent, {
      ...policy,
      cluster: "mainnet",
      mode: "compare",
      tipFloor: floor(),
      maxTipLamports: 5000n,
      maxTotalCostLamports: 15000n,
      ...overrides,
    });
  return { plan, rpc, state };
}
it("maps unordered in-flight responses by ID without counting invalid or pending bundles as failures", async () => {
  const a = Array.from({ length: 5 }, (_, i) => observation(i, "unknown"));
  const poll = mockEngine({
    value: [
      { bundle_id: a[2]!.bundleId, status: "Failed", landed_slot: null },
      { bundle_id: a[0]!.bundleId, status: "Landed", landed_slot: 900 },
      { bundle_id: a[3]!.bundleId, status: "Invalid", landed_slot: null },
      { bundle_id: a[1]!.bundleId, status: "Pending", landed_slot: null },
      null,
    ],
  });
  const rows = await readJitoLandings(a);
  expect(rows.map((x) => x.outcome)).toEqual(["landed", "unknown", "failed", "unknown", "unknown"]);
  expect(JSON.parse(String(poll.mock.calls[0]![1].body))).toMatchObject({ method: "getInflightBundleStatuses", params: [a.map((x) => x.bundleId)] });
  await expect(readJitoLandings([...a, a[0]!])).rejects.toThrow();
  await expect(readJitoLandings([a[0]!, a[0]!])).rejects.toThrow(/Duplicate/);
  mockEngine(null);
  expect((await readJitoLandings([a[0]!]))[0]?.outcome).toBe("unknown");
  for (const row of [
    { bundle_id: bundleId, status: "Failed" },
    { bundle_id: a[0]!.bundleId, status: "Landed", landed_slot: null },
    { bundle_id: a[0]!.bundleId, status: "ok" },
  ]) {
    mockEngine({ value: [row] });
    await expect(readJitoLandings([a[0]!])).rejects.toThrow();
  }
});
it("deduplicates polls, ignores stale and capped bids, and keeps unknown attempts in the eligibility denominator", () => {
  const landed = observation(1, "landed");
  const obs = [
    landed,
    landed,
    { ...landed, outcome: "unknown" as const },
    observation(2, "failed"),
    observation(3, "unknown"),
    { ...observation(4, "failed"), submittedAtMs: 0 },
    { ...observation(5, "landed"), tip: { ...landed.tip, capped: true } },
  ];
  const settings = { observations: obs, minLandingBps: 4000, minResolved: 2 };
  expect(evaluateJitoLanding(settings)[0]).toMatchObject({ landed: 1, failed: 1, unknown: 1, landingBps: 5000, lowerBoundBps: 3333, eligible: false });
  expect(evaluateJitoLanding({ ...settings, minLandingBps: 3333 })[0]?.eligible).toBe(true);
  expect(evaluateJitoLanding(settings)[1]?.landingBps).toBeNull();
  expect(() => evaluateJitoLanding({ ...settings, observations: [...obs, { ...landed, outcome: "failed" }] })).toThrow(/Conflicting/);
  expect(() => evaluateJitoLanding({ ...settings, observations: [{ ...landed, submittedAtMs: Date.now() + 20000 }] })).toThrow(/Invalid/);
  expect(() => evaluateJitoLanding({ ...settings, minResolved: 0 })).toThrow();
  expect(() => evaluateJitoLanding({ ...settings, minLandingBps: 10001 })).toThrow();
});
it("ranks ordinary and Jito routes on one blockhash, preserving preflight and exact cost caps", async () => {
  const { plan, state } = smartFixture();
  const cold = await plan();
  expect(cold.channel).toBe("rpc");
  expect(cold.landing).toBeNull();
  expect(cold.swap.quotes.map((q) => q.totalCostLamports)).toEqual([5000n, 6000n]);
  expect(state.hashes).toBe(1);
  expect(state.prices).toBe(1);
  expect("submit" in cold.swap).toBe(false);
  const checked = await cold.swap.preflight();
  const msg = getCompiledTransactionMessageDecoder().decode(checked.transaction.messageBytes);
  expect(msg.staticAccounts).not.toContain(cold.bid!.account);
  const limited = await plan({ maxTotalCostLamports: 5999n });
  expect(limited.swap.quotes).toHaveLength(1);
  await expect(plan({ maxTotalCostLamports: 4999n })).rejects.toThrow(/eligible/);
  state.genesis = "testnet";
  await expect(plan()).rejects.toThrow(/mainnet/);
});
it("picks the least expensive eligible tier, rejects clipped evidence and never downgrades private-only swaps", async () => {
  const { plan, state } = smartFixture();
  const observations = Array.from({ length: 20 }, (_, i) => observation(i, i < 6 || (i >= 10 && i < 19) ? "landed" : "failed", i < 10 ? 25 : 50));
  const landing = { observations, minLandingBps: 8000 };
  const best = await plan({ mode: "private-only", landing, minMicroLamportsPerCU: 99999n });
  expect(best.channel).toBe("jito");
  expect(best.bid).toMatchObject({ lamports: 3000n, percentile: 50 });
  expect(best.swap.selected.totalCostLamports).toBe(8000n);
  expect(best.swap.selected.priorityFeeLamports).toBe(0n);
  expect(state.prices).toBe(0);
  expect(best.swap.quotes).toHaveLength(1);
  expect("submit" in best.swap).toBe(true);
  await expect(plan({ mode: "private-only", landing, maxTipLamports: 2999n })).rejects.toThrow(/affordable/);
  await expect(plan({ mode: "private-only", landing: { ...landing, observations: [] } })).rejects.toThrow(/landing/);
  const pub = await plan({ landing, maxTipLamports: 2999n });
  expect(pub.channel).toBe("rpc");
  expect(pub.bid).toBeNull();
  expect(pub.swap.quotes).toHaveLength(1);
  const cheaper = await plan({ landing: { ...landing, minLandingBps: 6000 } });
  expect(cheaper.bid?.percentile).toBe(25);
});
it("uses current tip data on request and rejects stale feeds and cancelled comparisons", async () => {
  const { plan } = smartFixture();
  const read = vi.fn(async () =>
    Response.json([
      {
        time: new Date().toISOString(),
        landed_tips_25th_percentile: 0.000001234,
        landed_tips_50th_percentile: 0.000002,
        landed_tips_75th_percentile: 0.000003,
        landed_tips_95th_percentile: 0.00001,
        landed_tips_99th_percentile: 0.0001,
      },
    ]),
  );
  vi.stubGlobal("fetch", read);
  expect((await plan({ tipFloor: undefined })).bid?.lamports).toBe(1234n);
  expect(read).toHaveBeenCalledTimes(1);
  await expect(plan({ tipFloor: { ...floor(), timestampMs: 0 } })).rejects.toThrow(/Stale/);
  await expect(plan({ abortSignal: AbortSignal.abort() })).rejects.toThrow(/abort/i);
});
it("excludes unpriced tips and submits only the winning private message when the RPC bid exceeds its cap", async () => {
  const engine = mockEngine(bundleId);
  const { plan, rpc, state } = smartFixture();
  const conflict = venue(1, {
    build: (a, m) => ({
      ...venue(1).build(a, m),
      accounts: [...venue(1).build(a, m).accounts!, { address: JITO_TIP_ACCOUNTS[0]!, role: AccountRole.WRITABLE }],
    }),
  });
  await expect(plan({}, [conflict])).rejects.toThrow(/eligible/);
  expect(state.wire).toHaveLength(0);
  const signer = await generateKeyPairSigner();
  const result = await planSmartSwap(rpc, signer, { kind: "split", venues: [venue(1)] }, intent, {
    ...policy,
    cluster: "mainnet",
    mode: "compare",
    tipFloor: floor(),
    maxTotalCostLamports: 7000n,
    maxTipLamports: 2000n,
    minMicroLamportsPerCU: 1000000n,
  });
  if (result.channel !== "jito") throw new Error("Expected Jito");
  expect(result.swap.rejected.some((row) => row.id.startsWith("rpc:"))).toBe(true);
  const checked = await result.swap.preflight();
  expect(engine).not.toHaveBeenCalled();
  const signed = await signTransaction([signer.keyPair], checked.transaction);
  const receipt = await result.swap.submit(signed);
  expect(receipt.signature).toBe(getSignatureFromTransaction(signed));
  expect(engine).toHaveBeenCalledTimes(1);
  expect(state.wire).not.toContain(getBase64EncodedWireTransaction(signed));
});
it("only widens the RPC shortlist and keeps private-only comparisons off the fee RPC", async () => {
  const pools = Array.from({ length: 6 }, (_, i) => venue(i + 1));
  const { plan, state } = smartFixture();
  const wide = await plan({ optimizeRoutingFees: true }, pools);
  expect(wide.swap.quotes.filter((q) => q.id.startsWith("rpc:"))).toHaveLength(12);
  expect(wide.swap.quotes.filter((q) => q.id.startsWith("jito:"))).toHaveLength(8);
  expect(state.prices).toBe(1);
  const only = await plan({ mode: "private-only", optimizeRoutingFees: true, optimizeComputeMargin: true }, pools);
  expect(only.channel).toBe("jito");
  expect(only.swap.quotes).toHaveLength(8);
  expect(state.prices).toBe(1);
});

it("preserves split and bridge protections when both channels compete", async () => {
  const { rpc, plan, state } = smartFixture();
  const split = await plan({}, [venue(1, { maxInput: 4000n }), venue(2, { maxInput: 6000n })]);
  expect(split.swap.legs).toHaveLength(2);
  expect(split.swap.quotes).toHaveLength(2);
  const path = await planSmartSwap(
    rpc,
    owner,
    {
      kind: "path",
      pools: [venue(1, { outputMint: bridgeMint, quote: (x) => x * 2n }), venue(2, { inputMint: bridgeMint, quote: (x) => x * 50n })],
      intermediates: [{ mint: bridgeMint, account: bridge }],
    },
    intent,
    { ...policy, cluster: "mainnet", mode: "compare", tipFloor: floor(), maxTipLamports: 2000n, maxTotalCostLamports: 10000n },
  );
  expect(path.swap.legs).toHaveLength(2);
  expect(path.swap.quotes).toHaveLength(2);
  state.mid = 99n;
  await expect(path.swap.preflight()).rejects.toThrow(/intermediate/);
});

it("records only accepted adaptive submissions and uses the live-status reader on the next bid", async () => {
  const { rpc } = fixture(),
    signer = await generateKeyPairSigner();
  const tracker = new JitoLandingTracker(intent);
  const options = {
    ...policy,
    cluster: "mainnet" as const,
    mode: "private-only" as const,
    tracker,
    tipFloor: floor(),
    maxTipLamports: 3500n,
    maxTotalCostLamports: 9000n,
    minResolved: 1,
    targetLandingBps: 8000,
  };
  const plan = (opts: Partial<typeof options> = {}) => planAdaptiveSwap(rpc, signer, { kind: "split", venues: [venue(1)] }, intent, { ...options, ...opts });
  const engine = mockEngine(bundleId);
  const first = await plan();
  expect(first.decision.reason).toBe("baseline");
  if (first.channel !== "jito") throw new Error("Expected private plan");
  const { transaction } = await first.swap.preflight();
  const signed = await signTransaction([signer.keyPair], transaction);
  expect(tracker.report().accepted).toBe(0);
  expect(engine).not.toHaveBeenCalled();
  const receipt = await first.swap.submit(signed);
  expect(receipt.tracked).toBe(true);
  expect(tracker.report()).toMatchObject({ accepted: 1, unknown: 1, landed: 0 });
  await expect(first.swap.submit(signed)).rejects.toThrow(/already/);
  const mock = mockEngine({ value: [{ bundle_id: bundleId, status: "Failed", landed_slot: null }] });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2000);
  await tracker.refresh();
  const second = await plan();
  expect(second.bid).toMatchObject({ percentile: 50, lamports: 3000n });
  expect(second.swap.selected.totalCostLamports).toBe(8000n);
  expect(second.decision.reason).toBe("step-up");
  expect(mock).toHaveBeenCalledTimes(1);
  await expect(plan({ maxTipLamports: 2000n })).rejects.toThrow(/affordable/);
  await expect(plan({ maxTotalCostLamports: 7999n })).rejects.toThrow(/eligible/);
  await expect(plan({ tracker: new JitoLandingTracker({ inputMint: outputMint, outputMint: inputMint }) })).rejects.toThrow(/pair/);
});

it("never reports a rejected or uncertain submit as a landing or sends twice on a tracking error", async () => {
  const { rpc } = fixture(),
    signer = await generateKeyPairSigner();
  const tracker = new JitoLandingTracker(intent);
  const submit = async () => {
    const result = await planAdaptiveSwap(rpc, signer, { kind: "split", venues: [venue(1)] }, intent, {
      ...policy,
      tracker,
      cluster: "mainnet",
      mode: "private-only",
      maxTipLamports: 2000n,
      maxTotalCostLamports: 6500n,
      targetLandingBps: 8000,
      tipFloor: floor(),
    });
    if (result.channel !== "jito") throw new Error("Expected private plan");
    return result.swap.submit(await signTransaction([signer.keyPair], (await result.swap.preflight()).transaction));
  };
  const engine = mockEngine(bundleId);
  engine.mockRejectedValueOnce(new Error("timeout"));
  await expect(submit()).rejects.toThrow(/unconfirmed/);
  expect(tracker.report().accepted).toBe(0);
  vi.spyOn(tracker, "record").mockImplementationOnce(() => {
    throw new Error("storage error");
  });
  expect(await submit()).toMatchObject({ tracked: false, bundleId });
  expect(engine).toHaveBeenCalledTimes(2);
  expect(tracker.report().accepted).toBe(0);
});

it("replays the transaction fee separately from the swap and keeps rounding slack at the same price", () => {
  const row = { feeLamports: 15001n, signatures: 1, unitLimit: 1400000, unitsConsumed: 82778, microLamportsPerCU: 7143n };
  const result = replaySwapCost(row);
  expect(result).toMatchObject({
    paidLamports: 15001n,
    baseFeeLamports: 5000n,
    priorityFeeLamports: 10001n,
    standard: { feeLamports: 5651n },
    optimized: { feeLamports: 5621n, savedLamports: 9380n },
  });
  const limit = result.optimized.unitLimit!;
  expect(limit).toBeGreaterThanOrEqual(82778 + Math.ceil(82778 / 20));
  expect(priorityFeeLamports(limit + 1, 7143n)).toBe(622n);
  const free = replaySwapCost({ ...row, feeLamports: 10000n, signatures: 2, unitLimit: null, microLamportsPerCU: 0n });
  expect(free.optimized).toEqual({ unitLimit: null, feeLamports: 10000n, savedLamports: 0n });
  for (const invalid of [
    { feeLamports: 15000n },
    { unitLimit: null },
    { unitLimit: 82777 },
    { unitsConsumed: 0 },
    { unitLimit: 1400001 },
    { microLamportsPerCU: -1n },
    { signatures: 0 },
  ])
    expect(() => replaySwapCost({ ...row, ...invalid })).toThrow();
});

it("never raises a tight historical limit or recommends paying more for the same bid", () => {
  for (const units of [1, 499, 5000, 9001, 12000, 900000, 1350000, 1400000]) {
    for (const price of [0n, 1n, 3023n, 2000000n]) {
      const limit = Math.min(1400000, units + Math.min(100, Math.floor(units / 20)));
      const fee = 5000n + priorityFeeLamports(limit, price);
      const result = replaySwapCost({ feeLamports: fee, signatures: 1, unitLimit: limit, unitsConsumed: units, microLamportsPerCU: price });
      expect(result.optimized.feeLamports).toBe(fee);
      expect(result.optimized.unitLimit).toBe(limit);
    }
  }
});

function pricedSwap(change?: (state: ReturnType<typeof fixture>["state"], call: number) => void) {
  const f = fixture();
  const original = f.rpc.simulateTransaction;
  Object.assign(f.rpc, {
    simulateTransaction: (...args: Parameters<typeof original>) => {
      const tx = getTransactionDecoder().decode(Buffer.from(args[0], "base64"));
      const msg = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
      if (msg.version !== 0) throw new Error("Expected v0");
      const budget = msg.instructions.filter((ix) => msg.staticAccounts[ix.programAddressIndex] === BUDGET);
      const limit = Buffer.from(budget.find((ix) => ix.data?.[0] === 2)!.data!).readUInt32LE(1);
      const price = budget.find((ix) => ix.data?.[0] === 3);
      f.state.fee = 5000n + priorityFeeLamports(limit, price ? Buffer.from(price.data!).readBigUInt64LE(1) : 0n);
      change?.(f.state, f.state.wire.length + 1);
      return original(...args);
    },
  });
  return f;
}
const tuned = { optimizeComputeMargin: true, minMicroLamportsPerCU: 40000n };
it("uses a single bounded RPC reduction in adaptive mode and leaves Jito bids alone", async () => {
  const { rpc, state } = pricedSwap();
  let calls = 0;
  Object.assign(rpc, {
    getRecentPrioritizationFees: () => ({
      send: async () => {
        calls++;
        return Array.from({ length: 40 }, (_, i) => ({ slot: 100n - BigInt(i), prioritizationFee: i < 3 ? 0n : i < 10 ? 40000n : 1000n }));
      },
    }),
  });
  const opts = {
    ...policy,
    tracker: new JitoLandingTracker(intent),
    cluster: "mainnet" as const,
    mode: "compare" as const,
    minResolved: 1,
    targetLandingBps: 8000,
    tipFloor: floor(),
    maxTipLamports: 5000n,
    maxTotalCostLamports: 15000n,
  };
  const split = { kind: "split" as const, venues: [venue(1)] };
  const old = await planAdaptiveSwap(rpc, owner, split, intent, opts);
  expect(old.swap.selected.microLamportsPerCU).toBe(0n);
  const result = await planAdaptiveSwap(rpc, owner, split, intent, { ...opts, adaptivePriorityFeeBps: 2500 });
  expect(result.channel).toBe("rpc");
  expect(result.swap.selected).toMatchObject({ microLamportsPerCU: 30000n, priorityFeeLamports: 330n, congestion: { reductionMicroLamportsPerCU: 10000n } });
  expect(result.swap.quotes.find((q) => q.id.startsWith("jito:"))?.microLamportsPerCU).toBe(0n);
  expect((await result.swap.preflight()).amountOut).toBe(state.credit);
  const only = await planAdaptiveSwap(rpc, owner, split, intent, { ...opts, mode: "private-only", adaptivePriorityFeeBps: 2500 });
  expect(only.swap.selected).not.toHaveProperty("congestion");
  expect(calls).toBe(2);
});
const optimized = { ...tuned, optimizeRoutingFees: true, maxPriorityFeeLamports: 500n };

it("avoids a busy writable pool even when every original split touches it", async () => {
  const { rpc, state, plan } = pricedSwap();
  const hot = key(51);
  const pools = Array.from({ length: 6 }, (_, i) => {
    const v = venue(i + 1);
    return {
      ...v,
      quote: (x: bigint) => (x * (1010000n - x)) / 10000n,
      build: (x: bigint, min: bigint) => {
        const ix = v.build(x, min);
        return { ...ix, accounts: [...ix.accounts!, { address: key(51 + i), role: AccountRole.WRITABLE }] };
      },
    };
  });
  const original = rpc.simulateTransaction;
  Object.assign(rpc, {
    getRecentPrioritizationFees: (keys: string[]) => ({
      send: async () => Array.from({ length: 10 }, (_, i) => ({ slot: 100n - BigInt(i), prioritizationFee: keys.includes(hot) ? 900000n : 40000n })),
    }),
    simulateTransaction: (...args: Parameters<typeof original>) => {
      const msg = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(Buffer.from(args[0], "base64")).messageBytes);
      if (msg.version !== 0) throw new Error("Expected v0");
      state.credit = msg.instructions.reduce((sum, ix) => {
        const pool = pools.find((p) => p.programAddress === msg.staticAccounts[ix.programAddressIndex]);
        return pool ? sum + pool.quote(Buffer.from(ix.data!).readBigUInt64LE(0)) : sum;
      }, 0n);
      return original(...args);
    },
  });
  const options = { maxPriorityFeeLamports: 10000n };
  const base = await planMultiDexSwap(rpc, owner, pools, intent, options);
  const better = await planMultiDexSwap(rpc, owner, pools, intent, { ...options, optimizeRoutingFees: true });
  expect(base.quotes).toHaveLength(8);
  expect(base.selected.amountOut).toBe(1000000n);
  expect(better.quotes).toHaveLength(12);
  expect(better.selected.allocations.map((a) => a.venue)).toEqual(["v2", "v3"]);
  expect(better.selected.netOutputLamports - base.selected.netOutputLamports).toBe(5000n);
  expect(better.selected.microLamportsPerCU).toBe(40000n);
  const protectedPlan = await plan({ ...options, optimizeRoutingFees: true, optimizeComputeMargin: true }, pools);
  expect(protectedPlan.selected.amountOut).toBe(1005000n);
  expect(protectedPlan.plan.computeSavings?.lamports).toBe(20n);
  expect((await protectedPlan.preflight()).amountOut).toBe(1005000n);
});

it("checks a smaller paid budget when the default margin alone would exceed the priority cap", async () => {
  const { rpc, state } = pricedSwap();
  const run = (cap: bigint) => planMultiDexSwap(rpc, owner, [venue(1)], intent, { ...optimized, maxPriorityFeeLamports: cap });
  const fit = await run(420n);
  expect(fit.selected).toMatchObject({ microLamportsPerCU: 40000n, priorityFeeLamports: 420n, transactionFeeLamports: 5420n });
  expect(fit.plan.unitLimit).toBe(10500);
  expect(fit.plan.computeSavings).toBeUndefined();
  expect(state.wire).toHaveLength(3);
  await expect(run(419n)).rejects.toThrow();
  const protectedSwap = await pricedSwap().plan({ ...optimized, maxPriorityFeeLamports: 420n });
  expect((await protectedSwap.preflight()).amountOut).toBe(1000000n);
  const normal = await run(500n);
  expect(normal.plan.computeSavings?.lamports).toBe(20n);
  await expect(planMultiDexSwap(rpc, owner, [venue(1)], intent, { ...optimized, marginBps: 100 })).rejects.toThrow(/marginBps/);
  await expect(planMultiDexSwap(rpc, owner, [venue(1)], intent, { ...optimized, optimizeRoutingFees: 1 as unknown as boolean })).rejects.toThrow(/boolean/);
});

it.each([2, 3])("discards a cap-bound plan if the output changes on simulation %i", async (call) => {
  const { plan } = pricedSwap((s, n) => {
    if (n === call) s.credit--;
  });
  await expect(plan({ ...optimized, maxPriorityFeeLamports: 420n })).rejects.toThrow();
});

it("trims only a verified paid route, keeps the bid and rechecks the cheaper message before signing", async () => {
  const { plan, state } = pricedSwap();
  const r = await plan(tuned);
  expect(r.plan).toMatchObject({ unitLimit: 10500, computeSavings: { previousUnitLimit: 11000, lamports: 20n } });
  expect(r.selected).toMatchObject({ transactionFeeLamports: 5420n, priorityFeeLamports: 420n, microLamportsPerCU: 40000n });
  expect(state.wire).toHaveLength(3);
  expect(getBase64EncodedWireTransaction((await r.preflight()).transaction)).toBe(state.wire[2]);
  expect(state.wire[1]).not.toBe(state.wire[2]);
  expect(state.wire[3]).toBe(state.wire[2]);
});
it("keeps the default margin on opt-out, zero or flat fees, a clamped limit or variable compute", async () => {
  for (const opts of [
    { ...tuned, optimizeComputeMargin: false },
    { ...tuned, minMicroLamportsPerCU: 0n },
    { ...tuned, minMicroLamportsPerCU: 1n },
    { ...tuned, maxUnits: 10700 },
  ]) {
    const { plan, state } = pricedSwap();
    const r = await plan(opts);
    expect(r.plan.computeSavings).toBeUndefined();
    expect(r.plan.unitLimit).toBe("maxUnits" in opts ? opts.maxUnits : 11000);
    expect(state.wire).toHaveLength(2);
  }
  const f = pricedSwap((state, n) => {
    if (n === 2) state.consumed = 9999n;
  });
  expect((await f.plan(tuned)).plan.computeSavings).toBeUndefined();
  expect(f.state.wire).toHaveLength(2);
});
it.each(["units", "fee", "amount", "simulation"])("rejects a change in %s during the cheaper simulation", async (field) => {
  const { plan, state } = pricedSwap((s, n) => {
    if (n !== 3) return;
    if (field === "units") s.consumed = 9999n;
    if (field === "fee") s.fee = 5400n;
    if (field === "amount") s.credit = 999999n;
    if (field === "simulation") s.err = "InstructionError";
  });
  await expect(plan(tuned)).rejects.toThrow();
  expect(state.wire).toHaveLength(3);
});
it("preserves explicit margins and enforces fee caps", async () => {
  const { plan } = pricedSwap();
  await expect(plan({ ...tuned, marginBps: 1500 })).rejects.toThrow(/marginBps/);
  await expect(plan({ ...tuned, maxPriorityFeeLamports: 419n })).rejects.toThrow();
  await expect(plan({ ...tuned, maxTotalCostLamports: 5419n })).rejects.toThrow();
  expect((await plan({ ...tuned, maxTotalCostLamports: 5420n })).selected.totalCostLamports).toBe(5420n);
});

async function retryFixture() {
  const { state, rpc } = fixture();
  const signer = await generateKeyPairSigner();
  const plan = await planProtectedSwap(rpc, signer, { kind: "split", venues: [venue(1)] }, intent, policy);
  const transaction = (await plan.preflight()).transaction;
  const signed = await signTransaction([signer.keyPair], transaction);
  const signature = getSignatureFromTransaction(signed);
  const delivery = { slot: 100n, row: null as unknown };
  const send = vi.fn(async (_wire: string, _options: unknown) => signature);
  const read = vi.fn(async (_signatures: string[], _options: unknown) => ({ context: { slot: delivery.slot }, value: [delivery.row] }));
  Object.assign(rpc, {
    sendTransaction: (wire: string, options: unknown) => ({ send: () => send(wire, options) }),
    getSignatureStatuses: (signatures: string[], options: unknown) => ({ send: () => read(signatures, options) }),
  });
  state.wire.length = 0;
  return { state, rpc, signer, signed, signature, plan, send, read, delivery, transaction };
}
const observed = (confirmationStatus = "confirmed", err: unknown = null) => ({ slot: 100n, confirmationStatus, err });
const fast = { delayMs: 200 };
it("checks status after a send deadline and stops if the status node falls behind", async () => {
  const { rpc, plan, signed, delivery } = await retryFixture();
  delivery.slot = 102n;
  const send = vi.fn(
    ({ abortSignal }: { abortSignal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        abortSignal.addEventListener(
          "abort",
          () => {
            delivery.slot = 101n;
            reject(abortSignal.reason);
          },
          { once: true },
        );
      }),
  );
  Object.assign(rpc, { sendTransaction: () => ({ send }) });
  await expect(submitSwapWithRetry(plan, signed, { sendTimeoutMs: -1 })).rejects.toThrow(/timeout/);
  expect(await submitSwapWithRetry(plan, signed, { ...fast, sendTimeoutMs: 200 })).toMatchObject({ status: "unknown", reason: "status", attempts: 1 });
  expect(send).toHaveBeenCalledTimes(1);
});
it("bounds repeated silent drops to three identical sends", async () => {
  const { plan, signed, send, read } = await retryFixture();
  expect(await submitSwapWithRetry(plan, signed, { ...fast, maxAttempts: 3 })).toMatchObject({ status: "unknown", reason: "limit", attempts: 3 });
  expect(send).toHaveBeenCalledTimes(3);
  expect(new Set(send.mock.calls.map(([wire]) => wire)).size).toBe(1);
  expect(read).toHaveBeenCalledTimes(4);
});
it("rechecks each public attempt and retries only the original bytes after a dropped request", async () => {
  const { state, signed, signature, plan, send, read, delivery } = await retryFixture();
  const wire = getBase64EncodedWireTransaction(signed);
  send.mockRejectedValueOnce(new DOMException("lost", "TimeoutError")).mockImplementationOnce(async () => {
    delivery.row = observed();
    return signature;
  });
  const result = submitSwapWithRetry(plan, signed, fast);
  (signed.messageBytes as unknown as Uint8Array)[3] ^= 1;
  await expect(result).resolves.toEqual({ signature, attempts: 2, status: "confirmed" });
  expect(send).toHaveBeenCalledTimes(2);
  for (const args of send.mock.calls)
    expect(args).toEqual([wire, { encoding: "base64", maxRetries: 0n, skipPreflight: false, minContextSlot: 100n, preflightCommitment: "confirmed" }]);
  expect(read).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenCalledWith([signature], { searchTransactionHistory: true });
  expect(state.wire).toHaveLength(2);
  expect(state.wire).not.toContain(wire);
  expect(state.hashes).toBe(1);
});
it("reconciles a lost response before allowing any rebroadcast and serializes competing callers", async () => {
  const { signed, signature, plan, send, delivery } = await retryFixture();
  send.mockImplementationOnce(async () => {
    delivery.row = observed("finalized");
    throw new TypeError("fetch failed");
  });
  const attempts = await Promise.allSettled([submitSwapWithRetry(plan, signed, fast), submitSwapWithRetry(plan, signed, fast)]);
  expect(attempts.filter((x) => x.status === "fulfilled")).toEqual([{ status: "fulfilled", value: { signature, attempts: 1, status: "confirmed" } }]);
  expect(send).toHaveBeenCalledTimes(1);
  await expect(submitSwapWithRetry(plan, signed)).rejects.toThrow(/unused/);
});
it.each(["processed", "confirmed", "failed"] as const)("never resends a swap already observed as %s", async (status) => {
  const { signed, signature, plan, send, delivery } = await retryFixture();
  delivery.row = status === "failed" ? observed("confirmed", "AccountNotFound") : observed(status);
  expect(await submitSwapWithRetry(plan, signed)).toEqual({ signature, status, attempts: 0 });
  expect(send).not.toHaveBeenCalled();
});
it.each(["fee", "credit", "slot", "height", "err"] as const)("stops a retry when %s changes after the first send", async (field) => {
  const { state, signed, signature, plan, send } = await retryFixture();
  send.mockImplementationOnce(async () => {
    Object.assign(state, { [field]: { fee: 7000n, credit: 100n, slot: 109n, height: 649n, err: "InstructionError" }[field] });
    return signature;
  });
  expect(await submitSwapWithRetry(plan, signed, fast)).toEqual({ signature, attempts: 1, status: "unknown", reason: "preflight" });
  expect(send).toHaveBeenCalledTimes(1);
});
it("preserves the original guards and rejects copies, private plans and changed signatures", async () => {
  const { state, plan, signer, signed, transaction, send, read } = await retryFixture();
  const priv = await privateFixture();
  await expect(submitSwapWithRetry(priv.result, priv.signed)).rejects.toThrow(/public RPC/);
  await expect(submitSwapWithRetry({ ...plan }, signed)).rejects.toThrow(/unused/);
  await expect(submitSwapWithRetry(plan, transaction)).rejects.toThrow();
  const invalid = { ...signed, signatures: { [signer.address]: signatureBytes(new Uint8Array(64).fill(1)) } };
  await expect(submitSwapWithRetry(plan, invalid)).rejects.toThrow(/Invalid wallet signature/);
  await expect(submitSwapWithRetry(plan, priv.signed)).rejects.toThrow(/changed/);
  await expect(submitSwapWithRetry(plan, signed, { maxAttempts: 4 })).rejects.toThrow(/limits/);
  await expect(submitSwapWithRetry(plan, signed, { delayMs: 0 })).rejects.toThrow(/limits/);
  await expect(submitSwapWithRetry(plan, signed, { abortSignal: AbortSignal.abort() })).rejects.toThrow(/abort/i);
  expect(read).not.toHaveBeenCalled();
  const old = await plan.preflight();
  plan.preflight = async () => old;
  state.credit = 0n;
  expect(await submitSwapWithRetry(plan, signed)).toMatchObject({ status: "blocked", attempts: 0, reason: "preflight" });
  expect(send).not.toHaveBeenCalled();
});
it("stops on stale, missing or malformed status data and exposes read-only reconciliation", async () => {
  const { signed, plan, send, rpc, read, delivery, signature } = await retryFixture();
  const reader = rpc as unknown as Parameters<typeof getSwapStatus>[0];
  delivery.row = observed("confirmed");
  expect(await getSwapStatus(reader, signature)).toEqual({ slot: 100n, status: "confirmed" });
  delivery.row = {};
  await expect(getSwapStatus(reader, signature)).rejects.toThrow(/Invalid/);
  read.mockResolvedValueOnce({ context: { slot: 100n }, value: [] });
  await expect(getSwapStatus(reader, signature)).rejects.toThrow(/response/);
  delivery.slot = 99n;
  delivery.row = null;
  expect(await submitSwapWithRetry(plan, signed)).toMatchObject({ status: "blocked", reason: "status", attempts: 0 });
  expect(send).not.toHaveBeenCalled();
});
it.each(["rejected", "mismatch", "status", "abort", "limit"] as const)("reconciles and stops on %s", async (kind) => {
  const { signed, plan, send, signature, read } = await retryFixture();
  const controller = new AbortController();
  send.mockImplementationOnce(async () => {
    if (kind === "abort") controller.abort();
    if (kind === "rejected") throw new Error("simulation failed");
    if (kind === "mismatch") return "bad" as typeof signature;
    if (kind === "status") read.mockRejectedValueOnce(new TypeError("unavailable"));
    return signature;
  });
  const reason = { abort: "aborted", status: "status", limit: "limit", rejected: "send", mismatch: "send" }[kind];
  expect(await submitSwapWithRetry(plan, signed, { ...fast, maxAttempts: kind === "limit" ? 1 : 3, abortSignal: controller.signal })).toEqual({
    signature,
    status: "unknown",
    attempts: 1,
    reason,
  });
  expect(send).toHaveBeenCalledTimes(1);
});
