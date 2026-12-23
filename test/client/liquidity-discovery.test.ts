import { address, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, type Address } from "@solana/kit";
import { expect, it, vi } from "vitest";
import { concentratedLiquidityQuote, discoverLiquidity, type AdaptiveQuote } from "../../src/compute.js";
import { tickPrice } from "../../src/concentrated.js";
import { readRemoteJson } from "../../src/remote-json.js";
import { readJitoTipFloor } from "../../src/jito.js";

const key = (i: number) => getAddressDecoder().decode(new Uint8Array(32).fill(i));
const encode = (a: Address) => Buffer.from(getAddressEncoder().encode(a));
const orca = address("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
const cp = address("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
const token = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const config = address("2LecshUwdy9xi7meFgHtFJQNSKk4KdTrcpvaB56dP2NQ");
const pair = { inputMint: key(1), outputMint: key(2) };
const trader = { owner: key(3), source: key(4), destination: key(5) };
const mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
async function fixture(adaptive = false) {
  const accounts = new Map<Address, { owner: Address; data: Buffer }>();
  const create = (id: Address, owner: Address, size: number, tag: number[] = []) => {
    const data = Buffer.alloc(size);
    data.set(tag);
    accounts.set(id, { owner, data });
    return data;
  };
  const vault = (id: Address, mint: Address, owner: Address) => {
    const data = create(id, token, 165);
    data.set(encode(mint));
    data.set(encode(owner), 32);
    data.writeBigUInt64LE(1000000000n, 64);
    data[108] = 1;
  };
  const [pool] = await getProgramDerivedAddress({
    programAddress: orca,
    seeds: ["whirlpool", encode(config), encode(pair.inputMint), encode(pair.outputMint), new Uint8Array([1, adaptive ? 4 : 0])],
  });
  const whirl = create(pool, orca, 653, [63, 149, 209, 12, 225, 128, 99, 9]);
  whirl.set(encode(config), 8);
  whirl.writeUInt16LE(1, 41);
  whirl.writeUInt16LE(adaptive ? 1025 : 1, 43);
  const clock = create(address("SysvarC1ock11111111111111111111111111111111"), address("Sysvar1111111111111111111111111111111111111"), 40);
  clock.writeBigUInt64LE(102n, 0);
  clock.writeBigUInt64LE(3n, 16);
  clock.writeBigInt64LE(2000n, 32);
  const [oracle] = await getProgramDerivedAddress({ programAddress: orca, seeds: ["oracle", encode(pool)] });
  const oracleData = create(oracle, orca, 254, [139, 194, 131, 179, 140, 179, 229, 244]);
  encode(pool).copy(oracleData, 8);
  oracleData.writeUInt16LE(30, 48);
  oracleData.writeUInt16LE(600, 50);
  oracleData.writeUInt16LE(1, 62);
  oracleData.writeBigUInt64LE(1955n, 82);
  oracleData.writeInt32LE(-10, 102);
  whirl.writeUInt16LE(3000, 45);
  whirl.writeBigUInt64LE(1000000000n, 49);
  whirl.writeBigUInt64LE(1n, 73);
  for (const [i, offset] of [101, 181].entries()) {
    whirl.set(encode(key(i + 1)), offset);
    whirl.set(encode(key(i + 10)), offset + 32);
    vault(key(i + 10), key(i + 1), pool);
  }
  const arrays: Buffer[] = [];
  for (const start of [0, -88, -176, 88, 176]) {
    const [id] = await getProgramDerivedAddress({ programAddress: orca, seeds: ["tick_array", encode(pool), String(start)] });
    const dynamic = start === 0;
    const arr = dynamic ? create(id, orca, 260, [17, 216, 246, 142, 225, 199, 218, 56]) : create(id, orca, 9988, [69, 97, 189, 190, 110, 7, 66, 187]);
    arr.writeInt32LE(start, 8);
    arr.set(encode(pool), dynamic ? 12 : 9956);
    if (dynamic) {
      arr[44] = 16;
      arr[64] = 1;
      arr.writeBigUInt64LE(100000000n, 65);
      arr.writeBigUInt64LE(100000000n, 81);
    } else if (start === -88) {
      const pos = 12 + 84 * 113;
      arr[pos] = 1;
      arr.writeBigUInt64LE(100000000n, pos + 1);
      arr.writeBigUInt64LE(100000000n, pos + 17);
    }
    arrays.push(arr);
  }
  const ray = key(30);
  const state = create(ray, cp, 637, [247, 237, 227, 245, 215, 195, 222, 70]);
  const [authority] = await getProgramDerivedAddress({ programAddress: cp, seeds: ["vault_and_lp_mint_auth_seed"] });
  for (const [offset, id] of [
    [8, key(31)],
    [72, key(32)],
    [104, key(33)],
    [168, key(1)],
    [200, key(2)],
    [232, token],
    [264, token],
    [296, key(34)],
  ] as const)
    state.set(encode(id), offset);
  vault(key(32), key(1), authority);
  vault(key(33), key(2), authority);
  create(key(31), cp, 236, [218, 244, 33, 104, 203, 203, 43, 111]).writeBigUInt64LE(3000n, 12);
  create(key(34), cp, 4075, [122, 174, 197, 53, 129, 9, 165, 132]).set(encode(ray), 11);
  const read = vi.fn((keys: Address[], options: { minContextSlot?: bigint }) => ({
    send: async () => {
      const second = options.minContextSlot !== undefined;
      if (second) expect(options.minContextSlot).toBe(100n);
      return {
        context: { slot: second ? response.slot : 100n },
        value: keys.map((k) => {
          const a = accounts.get(k);
          return a ? { owner: a.owner, executable: false, data: [a.data.toString("base64"), "base64"] } : null;
        }),
      };
    },
  }));
  const response = { genesis: mainnet, slot: 102n };
  const rpc = { getGenesisHash: () => ({ send: async () => response.genesis }), getMultipleAccounts: read } as unknown as Parameters<
    typeof discoverLiquidity
  >[0];
  return { rpc, pool, ray, whirl, state, arrays, accounts, response, read, oracleData, clock };
}

it("requires an active adaptive oracle and never falls back to the base fee", async () => {
  const { rpc, pool, oracleData } = await fixture(true);
  expect((await discoverLiquidity(rpc, pair, { pools: [pool] })).pools).toHaveLength(0);
  const engine = vi.fn<AdaptiveQuote>((amount) => ({ tokenIn: amount, tokenEstOut: amount - 5n }));
  const read = () => discoverLiquidity(rpc, pair, { pools: [pool], adaptiveFees: engine });
  const p = (await read()).pools[0]!;
  expect(p.adaptive).toBe(true);
  expect(p.quote(100n)).toBe(95n);
  const args = engine.mock.calls[0]!;
  expect(args[4].adaptiveFeeVariables).toMatchObject({ lastReferenceUpdateTimestamp: 1955n, tickGroupIndexReference: -10 });
  expect(args[5][1]!.ticks[84]!.liquidityNet).toBe(100000000n);
  expect(args[6]).toBe(2000n);
  expect(p.bind(trader).build(100n, 90n).accounts!.at(-1)!.role).toBe(1);
  engine.mockReturnValueOnce({ tokenIn: 99n, tokenEstOut: 98n });
  expect(p.quote(100n)).toBeNull();
  engine.mockImplementationOnce(() => {
    throw new Error("Insufficient tick data");
  });
  expect(p.quote(100n)).toBeNull();
  oracleData.writeBigUInt64LE(2001n, 40);
  expect((await read()).pools).toHaveLength(0);
  oracleData.writeBigUInt64LE(0n, 40);
  oracleData.set(encode(key(45)), 8);
  expect((await read()).rejected[0]!.reason).toMatch(/oracle/);
});

it("builds Whirlpool v2 with the correct token programs and rejects mismatched vaults and clocks", async () => {
  const { rpc, pool, accounts, clock } = await fixture();
  const token22 = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
  const mint = Buffer.alloc(278);
  mint[45] = 1;
  mint[165] = 1;
  mint.writeUInt16LE(1, 166);
  mint.writeUInt16LE(108, 168);
  mint.writeBigUInt64LE(3n, 260);
  mint.writeBigUInt64LE(99999n, 268);
  mint.writeUInt16LE(100, 276);
  accounts.set(pair.inputMint, { data: mint, owner: token22 });
  accounts.set(pair.outputMint, { data: mint.subarray(0, 82), owner: token });
  const vault = Buffer.concat([accounts.get(key(10))!.data, Buffer.from([2, 2, 0, 8, 0]), Buffer.alloc(8)]);
  accounts.set(key(10), { data: vault, owner: token22 });
  const read = () => discoverLiquidity(rpc, pair, { pools: [pool], token2022: true });
  expect((await discoverLiquidity(rpc, pair, { pools: [pool] })).pools).toHaveLength(0);
  const p = (await read()).pools[0]!;
  expect(p.inputFee).toEqual({ basisPoints: 100, maximumFee: 99999n });
  expect(p.quote(100000n)).toBe(98693n);
  const ix = p.bind(trader).build(100000n, 98000n);
  expect(ix.accounts!.length).toBe(15);
  expect(ix.accounts!.slice(0, 2).map((m) => m.address)).toEqual([token22, token]);
  expect(ix.data!.length).toBe(43);
  expect([...ix.data!.slice(0, 8)]).toEqual([43, 4, 237, 11, 26, 201, 30, 98]);
  expect(ix.data![42]).toBe(0);
  vault[166] = 7;
  expect((await read()).pools).toHaveLength(0);
  clock.writeBigUInt64LE(99n, 0);
  expect((await read()).rejected[0]!.reason).toMatch(/Clock/);
});

it("rounds at each tick, handles both directions and refuses fills beyond observed liquidity", () => {
  expect(tickPrice(443636)).toBe(79226673515401279992447579055n);
  expect(tickPrice(-443636)).toBe(4295048016n);
  for (const aToB of [false, true]) {
    const sign = aToB ? -1 : 1;
    const props = {
      aToB,
      sqrtPriceX64: 1n << 64n,
      liquidity: 1000000000n,
      feeMillionths: 3000n,
      ticks: [
        { index: sign * 4, liquidityNet: 100000000n },
        { index: sign * 10, liquidityNet: -100000000n },
      ],
      endTick: sign * 50,
    };
    const quote = concentratedLiquidityQuote(props);
    expect(quote(1000000n)).toBe(aToB ? 995964n : 996042n);
    expect(quote(3000000n)).toBeNull();
    expect(() => concentratedLiquidityQuote({ ...props, ticks: [...props.ticks].reverse() })).toThrow();
    expect(() => concentratedLiquidityQuote({ ...props, liquidity: 1n, ticks: [{ index: sign * 4, liquidityNet: aToB ? 2n : -2n }] })).toThrow(/Impossible/);
    expect(() => concentratedLiquidityQuote({ ...props, feeMillionths: 1000000n })).toThrow();
  }
});

it("binds both programs to the same bank and preserves exact input and on-chain minimums", async () => {
  const { rpc, pool, ray, read } = await fixture();
  const r = await discoverLiquidity(rpc, pair, { pools: [pool, ray], ttlSlots: 4 });
  expect(r.rejected).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(r.pools.map((p) => p.dex)).toEqual(["Orca", "Raydium"]);
  expect(r.pools[0]!.quote(300000n)).toBe(299007n);
  for (const p of r.pools) {
    const v = p.bind(trader);
    expect(v).toMatchObject({ validFromSlot: 102n, expiresAtSlot: 106n });
    const ix = v.build(300000n, 290000n);
    const data = Buffer.from(ix.data!);
    expect(data.readBigUInt64LE(8)).toBe(300000n);
    expect(data.readBigUInt64LE(16)).toBe(290000n);
    expect(ix.accounts).toHaveLength(p.dex === "Orca" ? 11 : 13);
    if (p.dex === "Orca") expect([...data.subarray(40)]).toEqual([1, 1]);
  }
  const reversed = await discoverLiquidity(rpc, { inputMint: key(2), outputMint: key(1) }, { pools: [pool] });
  expect(reversed.pools[0]!.quote(300000n)).toBe(299010n);
  const ix = reversed.pools[0]!.bind(trader).build(300000n, 290000n);
  expect(ix.data![41]).toBe(0);
  expect(ix.accounts![3]!.address).toBe(trader.destination);
});

it("isolates malformed pools and rejects stale banks, unrelated arrays and unsupported fees", async () => {
  const { rpc, pool, ray, arrays, state, accounts, response, whirl } = await fixture();
  const read = () => discoverLiquidity(rpc, pair, { pools: [pool, ray] });
  arrays[0]![44] = 0;
  expect((await read()).pools.map((p) => p.dex)).toEqual(["Raydium"]);
  arrays[0]![44] = 16;
  arrays[1]!.set(encode(ray), 9956);
  state[390] = 1;
  expect((await read()).rejected).toHaveLength(2);
  arrays[1]!.set(encode(pool), 9956);
  state[390] = 0;
  accounts.get(key(33))!.data.set(encode(key(88)), 32);
  expect((await read()).pools.map((p) => p.dex)).toEqual(["Orca"]);
  whirl[43] = 2;
  expect((await read()).pools).toHaveLength(0);
  response.slot = 99n;
  await expect(read()).rejects.toThrow(/snapshot/);
  response.genesis = "wrong";
  await expect(read()).rejects.toThrow(/mainnet/);
  await expect(discoverLiquidity(rpc, pair, { pools: [pool, pool] })).rejects.toThrow(/distinct/);
  await expect(discoverLiquidity(rpc, pair, { abortSignal: AbortSignal.abort() })).rejects.toThrow(/abort/i);
});

it("counts streamed UTF-8 bytes, stops oversized reads and omits invalid response text from errors", async () => {
  const body = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([34, 195]));
          controller.enqueue(new Uint8Array([169, 34]));
          controller.close();
        },
      }),
    );
  expect(await readRemoteJson(body(), 4)).toBe("é");
  const large = body();
  await expect(readRemoteJson(large, 3)).rejects.toThrow(/size limit/);
  expect(large.body?.locked).toBe(false);
  await expect(readRemoteJson(new Response("invalid payload"), 32)).rejects.toThrow(/^Invalid JSON response$/);
});

it("rejects an oversized Jito feed even without a length header", async () => {
  const mock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(" ".repeat(256 * 1024) + "[]"));
  try {
    await expect(readJitoTipFloor()).rejects.toThrow(/size limit/);
  } finally {
    mock.mockRestore();
  }
});

it("isolates oversized pool listings and blocks redirects", async () => {
  const { rpc, pool } = await fixture();
  const cancel = vi.fn();
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url) =>
      String(url).includes("raydium")
        ? new Response(new ReadableStream({ cancel }), { headers: { "Content-Length": String(2 * 1024 * 1024 + 1) } })
        : Response.json({ data: [{ whirlpoolsConfig: config, address: pool }] }),
    );
  try {
    const result = await discoverLiquidity(rpc, pair);
    expect(result.missing).toEqual(["Raydium"]);
    expect(result.pools).toHaveLength(1);
    expect(cancel).toHaveBeenCalledOnce();
    for (const [, init] of mock.mock.calls) expect(init).toMatchObject({ redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" });
  } finally {
    mock.mockRestore();
  }
});

it("uses public listings only for candidate IDs and keeps a working provider when the other fails", async () => {
  const { rpc, pool } = await fixture();
  const fake = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).includes("raydium")) throw new Error("Unavailable");
    expect(String(url)).toContain("tokensBothOf=");
    return Response.json({
      data: [
        { whirlpoolsConfig: config, address: pool, sqrtPrice: "0" },
        { whirlpoolsConfig: config, address: pool },
      ],
    });
  });
  try {
    const result = await discoverLiquidity(rpc, pair);
    expect(result.missing).toEqual(["Raydium"]);
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0]!.quote(300000n)).toBe(299007n);
  } finally {
    fake.mockRestore();
  }
});
