import { readRemoteJson } from "./remote-json.js";
import {
  AccountRole,
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  getBase64Encoder,
  type Address,
  type Instruction,
  type Rpc,
  type GetMultipleAccountsApi,
  type GetGenesisHashApi,
} from "@solana/kit";
import { constantProductQuote, type DexVenue } from "./multi-dex.js";
import { concentratedLiquidityQuote, tickPrice } from "./concentrated.js";
import type { SwapIntent } from "./swap-routing.js";
import { mintTransferFee, validateVaultExtensions, withTransferFees, type TransferFee } from "./transfer-fees.js";
import { adaptiveQuote, tickData, type AdaptiveQuote, type QuoteArray } from "./adaptive-fees.js";

const CP = address("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
const ORCA = address("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
const CONFIG = address("2LecshUwdy9xi7meFgHtFJQNSKk4KdTrcpvaB56dP2NQ");
const TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN22 = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const MEMO = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const CLOCK = address("SysvarC1ock11111111111111111111111111111111");
const SYSVAR = address("Sysvar1111111111111111111111111111111111111");
const MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const utf = (s: string) => new TextEncoder().encode(s);
const encode = (a: Address) => getAddressEncoder().encode(a);
const pda = async (programAddress: Address, ...seeds: Parameters<typeof getProgramDerivedAddress>[0]["seeds"]) =>
  (await getProgramDerivedAddress({ programAddress, seeds }))[0];
type Pair = Pick<SwapIntent, "inputMint" | "outputMint">;
type Trader = Pick<SwapIntent, "owner" | "source" | "destination">;
type DiscoveryRpc = Rpc<GetMultipleAccountsApi & GetGenesisHashApi>;

export interface LiquidityOptions {
  /** Supply Orca's swapQuoteByInputToken to include adaptive pools. */
  adaptiveFees?: AdaptiveQuote;
  /** Include Token-2022 pools with supported mint and vault extensions. */
  token2022?: boolean;
  /** Override public discovery with an ordered set of up to twelve candidate accounts. */
  pools?: readonly Address[];
  ttlSlots?: number;
  abortSignal?: AbortSignal;
}
export interface DiscoveredPool extends Pair {
  adaptive?: boolean;
  inputFee?: TransferFee;
  outputFee?: TransferFee;
  pool: Address;
  dex: "Orca" | "Raydium";
  quote: DexVenue["quote"];
  /** Bind local trader accounts only after validating the market snapshot. */
  bind: (trader: Trader) => DexVenue;
}

async function listings({ inputMint, outputMint }: Pair, signal?: AbortSignal, adaptive = false) {
  const a = address(inputMint),
    b = address(outputMint);
  const urls = [
    "https://api.orca.so/v2/solana/pools?tokensBothOf=" + a + "," + b + "&size=20",
    "https://api-v3.raydium.io/pools/info/mint?mint1=" + a + "&mint2=" + b + "&poolType=standard&poolSortField=liquidity&sortType=desc&pageSize=50&page=1",
  ];
  const results = await Promise.allSettled(
    urls.map(async (url, i) => {
      const response = await fetch(url, {
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
      if (!response.ok) throw new Error("Pool listing failed");
      const data = await readRemoteJson(response, 2 * 1024 * 1024);
      const outer = data && typeof data === "object" && "data" in data ? data.data : undefined;
      const rows = i === 0 ? outer : outer && typeof outer === "object" && "data" in outer ? outer.data : undefined;
      if (!Array.isArray(rows)) throw new Error("Invalid listing");
      const pools: Address[] = [];
      for (const row of rows.slice(0, 50)) {
        if (!row || (i === 1 && row.programId !== CP)) continue;
        if (i === 0 && (row.whirlpoolsConfig !== CONFIG || (!adaptive && row.adaptiveFeeEnabled === true))) continue;
        try {
          pools.push(address(i === 0 ? row.address : row.id));
        } catch {
          continue;
        }
      }
      if (i === 0 && adaptive) {
        // Interleave fee models so one unavailable tick window does not hide
        // the next adaptive pool behind the six-venue limit.
        const dynamic = new Set(
          rows
            .slice(0, 50)
            .filter((r) => r?.adaptiveFeeEnabled === true)
            .map((r) => r.address),
        );
        const variable = pools.filter((id) => dynamic.has(id)),
          fixed = pools.filter((id) => !dynamic.has(id));
        return Array.from({ length: Math.max(variable.length, fixed.length) }, (_, j) => [variable[j], fixed[j]])
          .flat()
          .filter((id): id is Address => !!id);
      }
      return pools;
    }),
  );
  signal?.throwIfAborted();
  const missing: string[] = [];
  const lists = results.map((r, i) => {
    if (r.status === "fulfilled") return r.value;
    missing.push(i ? "Raydium" : "Orca");
    return [];
  });
  const ids = new Set<Address>();
  for (let j = 0; j < 50 && ids.size < 12; j++) for (const list of lists) if (list[j] && ids.size < 12) ids.add(list[j]!);
  return { ids: [...ids], missing };
}
interface Raw {
  owner: Address;
  executable: boolean;
  data: readonly [string, string];
}
function bytes(a: Raw | null | undefined, owner: Address, min: number, tag?: number[]) {
  if (!a || a.executable !== false || a.owner !== owner || a.data[1] !== "base64" || a.data[0].length > 32768) throw new Error("Unexpected liquidity account");
  const buf = Uint8Array.from(getBase64Encoder().encode(a.data[0]));
  if (buf.length < min || tag?.some((n, i) => buf[i] !== n)) throw new Error("Invalid liquidity layout");
  return new DataView(buf.buffer);
}
const key = (v: DataView, i: number) => getAddressDecoder().decode(new Uint8Array(v.buffer), i);
const u64 = (v: DataView, i: number) => v.getBigUint64(i, true);
const u128 = (v: DataView, i: number) => u64(v, i) + (u64(v, i + 8) << 64n);
const ro = (address: Address) => ({ address, role: AccountRole.READONLY });
const rw = (address: Address) => ({ address, role: AccountRole.WRITABLE });
const signer = (address: Address) => ({ address, role: AccountRole.READONLY_SIGNER });
function swapData(input: bigint, min: bigint, orca?: boolean, v2 = false) {
  if (input < 1n || input >= 1n << 64n || min < 1n || min >= 1n << 64n) throw new RangeError("Invalid swap amount");
  const data = new Uint8Array(orca === undefined ? 24 : v2 ? 43 : 42);
  data.set(orca === undefined ? [143, 190, 90, 218, 196, 30, 51, 222] : v2 ? [43, 4, 237, 11, 26, 201, 30, 98] : [248, 198, 158, 145, 225, 117, 135, 200]);
  const view = new DataView(data.buffer);
  view.setBigUint64(8, input, true);
  view.setBigUint64(16, min, true);
  if (orca !== undefined) {
    // Zero is Whirlpool's no-explicit-limit sentinel.
    data[40] = 1;
    data[41] = Number(orca);
  }
  return data;
}

async function layout(pool: Address, account: Raw | null, pair: Pair, options: LiquidityOptions) {
  const orca = account?.owner === ORCA;
  const program = orca ? ORCA : CP;
  const v = orca ? bytes(account, ORCA, 653, [63, 149, 209, 12, 225, 128, 99, 9]) : bytes(account, CP, 637, [247, 237, 227, 245, 215, 195, 222, 70]);
  const mintA = key(v, orca ? 101 : 168),
    mintB = key(v, orca ? 181 : 200);
  const aToB = pair.inputMint === mintA;
  if ((aToB ? mintB : mintA) !== pair.outputMint || (!aToB && mintB !== pair.inputMint)) throw new Error("Unexpected mint pair");
  const vaultA = key(v, orca ? 133 : 72),
    vaultB = key(v, orca ? 213 : 104);
  if (vaultA === vaultB) throw new Error("Duplicate vault");
  const common = { pool, program, v, mintA, mintB, vaultA, vaultB, aToB };
  if (!orca) {
    const supported = (k: Address) => k === TOKEN || (options.token2022 && k === TOKEN22);
    if (!supported(key(v, 232)) || !supported(key(v, 264)) || v.getUint8(329) & 4 || v.getUint8(390)) throw new Error("Unsupported CP pool");
    const config = key(v, 8),
      observation = key(v, 296);
    const authority = await pda(CP, utf("vault_and_lp_mint_auth_seed"));
    return { ...common, orca: false as const, authority, config, observation, keys: [vaultA, vaultB, config, observation] };
  }
  const spacing = v.getUint16(41, true),
    current = v.getInt32(81, true);
  const adaptive = spacing !== v.getUint16(43, true);
  if (!spacing || key(v, 8) !== CONFIG || (adaptive && !options.adaptiveFees) || Math.abs(current) > 443636)
    throw new Error("Unsupported Whirlpool configuration");
  const price = u128(v, 65);
  if (price < tickPrice(current) || (current < 443636 && price > tickPrice(current + 1))) throw new Error("Inconsistent tick price");
  const expected = await pda(ORCA, utf("whirlpool"), encode(CONFIG), encode(mintA), encode(mintB), new Uint8Array(v.buffer, 43, 2));
  if (expected !== pool) throw new Error("Invalid Whirlpool address");
  const span = 88 * spacing;
  const base = Math.floor((current + (aToB ? 0 : spacing)) / span) * span;
  const starts = [0, 1, 2].map((i) => base + (aToB ? -1 : 1) * i * span).filter((i) => i <= 443636 && i + span > -443636);
  if (!starts.length) throw new Error("No available tick arrays");
  const arrays = await Promise.all(starts.map((index) => pda(ORCA, utf("tick_array"), encode(pool), utf(String(index)))));
  const oracle = await pda(ORCA, utf("oracle"), encode(pool));
  return {
    ...common,
    orca: true as const,
    authority: pool,
    spacing,
    current,
    price,
    starts,
    arrays,
    oracle,
    adaptive,
    keys: [vaultA, vaultB, ...arrays, ...(adaptive ? [oracle] : [])],
  };
}

type Layout = Awaited<ReturnType<typeof layout>>;
type Read = (id: Address) => Raw | null | undefined;
function whirlpoolQuote(s: Extract<Layout, { orca: true }>, read: Read, engine?: AdaptiveQuote, timestamp?: bigint) {
  const arrays: QuoteArray[] = [];
  const ticks: { index: number; liquidityNet: bigint }[] = [];
  const { spacing, current, starts, aToB } = s;
  for (const [n, id] of s.arrays.entries()) {
    const raw = read(id);
    const dynamic = bytes(raw, ORCA, 12).getUint8(0) === 17;
    const v = dynamic ? bytes(raw, ORCA, 148, [17, 216, 246, 142, 225, 199, 218, 56]) : bytes(raw, ORCA, 9988, [69, 97, 189, 190, 110, 7, 66, 187]);
    const start = starts[n]!;
    const frame: QuoteArray = { startTickIndex: start, ticks: [] };
    if (s.adaptive) arrays.push(frame);
    if (key(v, dynamic ? 12 : 9956) !== s.pool || v.getInt32(8, true) !== start) throw new Error("Unrelated tick array");
    let offset = dynamic ? 60 : 12;
    const bitmap = dynamic ? u128(v, 44) : 0n;
    for (let i = 0; i < 88; i++) {
      const active = v.getUint8(offset);
      if (s.adaptive) frame.ticks.push(tickData(v, offset + 1, !!active));
      if (active > 1 || (dynamic && Number((bitmap >> BigInt(i)) & 1n) !== active)) throw new Error("Invalid tick bitmap");
      if (active) {
        const index = start + i * spacing;
        const liquidityNet = BigInt.asIntN(128, u128(v, offset + 1));
        const gross = u128(v, offset + 17);
        if (!gross || gross < liquidityNet || gross < -liquidityNet) throw new Error("Invalid tick liquidity");
        if (aToB ? index <= current : index > current) ticks.push({ index, liquidityNet });
      }
      offset += dynamic && !active ? 1 : 113;
    }
    if (dynamic && offset !== v.byteLength) throw new Error("Invalid dynamic array size");
  }
  ticks.sort((a, b) => (aToB ? b.index - a.index : a.index - b.index));
  const last = starts.at(-1)!;
  const endTick = aToB ? Math.max(-443636, last) : Math.min(443636, last + spacing * 88 - 1);
  const fixed = concentratedLiquidityQuote({
    aToB,
    sqrtPriceX64: s.price,
    liquidity: u128(s.v, 49),
    feeMillionths: BigInt(s.v.getUint16(45, true)),
    ticks,
    endTick,
  });
  if (!s.adaptive) return fixed;
  const oracle = bytes(read(s.oracle), ORCA, 254, [139, 194, 131, 179, 140, 179, 229, 244]);
  if (!engine || timestamp === undefined || key(oracle, 8) !== s.pool) throw new Error("Invalid adaptive oracle");
  return adaptiveQuote(engine, s.v, oracle, arrays, aToB, timestamp);
}
function venue(s: Layout, read: Read, validFromSlot: bigint, expiresAtSlot: bigint, options: LiquidityOptions): DiscoveredPool {
  const { pool, program, aToB, vaultA, vaultB, v } = s;
  const inputMint = aToB ? s.mintA : s.mintB,
    outputMint = aToB ? s.mintB : s.mintA;
  const clock = options.token2022 || (s.orca && s.adaptive) ? bytes(read(CLOCK), SYSVAR, 40) : undefined;
  if (clock && u64(clock, 0) !== validFromSlot) throw new Error("Clock and snapshot slots differ");
  function token(mint: Address): { program: Address; fee?: TransferFee } {
    if (!options.token2022) return { program: TOKEN };
    const raw = read(mint);
    if (raw?.owner !== TOKEN22 && raw?.owner !== TOKEN) throw new Error("Unsupported token program");
    const data = bytes(raw, raw.owner, 82);
    if (data.getUint8(45) !== 1) throw new Error("Uninitialized mint");
    if (raw.owner === TOKEN22) return { program: TOKEN22, fee: mintTransferFee(new Uint8Array(data.buffer), u64(clock!, 16)) };
    if (data.byteLength !== 82) throw new Error("Invalid token mint");
    return { program: TOKEN };
  }
  const a = token(s.mintA),
    b = token(s.mintB);
  if (!s.orca && (key(v, 232) !== a.program || key(v, 264) !== b.program)) throw new Error("Pool token program mismatch");
  const input = aToB ? a : b,
    output = aToB ? b : a;
  const v2 = a.program === TOKEN22 || b.program === TOKEN22;
  function reserve(id: Address, mint: Address, i: number) {
    const side = i === 0 ? a : b;
    const vault = bytes(read(id), side.program, 165);
    if (side.program === TOKEN22) validateVaultExtensions(vault, !!side.fee);
    if ((side.program === TOKEN && vault.byteLength !== 165) || key(vault, 0) !== mint || key(vault, 32) !== s.authority || vault.getUint8(108) !== 1)
      throw new Error("Invalid token vault");
    let value = u64(vault, 64);
    if (!s.orca) for (const start of [341, 357, 397]) value -= u64(v, start + i * 8);
    if (value <= 0n) throw new Error("No tradable reserves");
    return value;
  }
  const left = reserve(vaultA, s.mintA, 0),
    right = reserve(vaultB, s.mintB, 1);
  let price: DexVenue["quote"];
  if (s.orca) price = whirlpoolQuote(s, read, options.adaptiveFees, clock?.getBigInt64(32, true));
  else {
    const cfg = bytes(read(s.config), CP, 20, [218, 244, 33, 104, 203, 203, 43, 111]);
    const obs = bytes(read(s.observation), CP, 43, [122, 174, 197, 53, 129, 9, 165, 132]);
    if (key(obs, 11) !== pool) throw new Error("Invalid observation account");
    price = constantProductQuote(aToB ? left : right, aToB ? right : left, u64(cfg, 12));
  }
  const gross = (x: bigint) => {
    const out = price(x);
    return out !== null && out <= (aToB ? right : left) ? out : null;
  };
  const quote = v2 ? withTransferFees(gross, input.fee, output.fee) : gross;
  return {
    pool,
    ...(s.orca && s.adaptive && { adaptive: true }),
    ...(input.fee && { inputFee: input.fee }),
    ...(output.fee && { outputFee: output.fee }),
    dex: s.orca ? "Orca" : "Raydium",
    inputMint,
    outputMint,
    quote,
    bind({ owner, source, destination }) {
      function build(input: bigint, min: bigint): Instruction {
        if (s.orca) {
          const [first, second = first, third = second] = s.arrays;
          return {
            programAddress: program,
            accounts: [
              ...(v2 ? [ro(a.program), ro(b.program), ro(MEMO)] : [ro(TOKEN)]),
              signer(owner),
              rw(pool),
              ...(v2 ? [ro(s.mintA), ro(s.mintB)] : []),
              rw(aToB ? source : destination),
              rw(vaultA),
              rw(aToB ? destination : source),
              rw(vaultB),
              rw(first!),
              rw(second!),
              rw(third!),
              v2 || s.adaptive ? rw(s.oracle) : ro(s.oracle),
            ],
            data: swapData(input, min, aToB, v2),
          };
        }
        return {
          programAddress: program,
          accounts: [
            signer(owner),
            ro(s.authority),
            ro(s.config),
            rw(pool),
            rw(source),
            rw(destination),
            rw(aToB ? vaultA : vaultB),
            rw(aToB ? vaultB : vaultA),
            ro(aToB ? a.program : b.program),
            ro(aToB ? b.program : a.program),
            ro(inputMint),
            ro(outputMint),
            rw(s.observation),
          ],
          data: swapData(input, min),
        };
      }
      return { id: pool, programAddress: program, inputMint, outputMint, validFromSlot, expiresAtSlot, quote, build };
    },
  };
}

/** Read public mainnet accounts. Listings supply addresses only. All final prices share one RPC bank. */
export async function discoverLiquidity(rpc: DiscoveryRpc, pair: Pair, options: LiquidityOptions = {}) {
  const { abortSignal, ttlSlots = 8, pools } = options;
  abortSignal?.throwIfAborted();
  if (pair.inputMint === pair.outputMint || !Number.isInteger(ttlSlots) || ttlSlots < 1 || ttlSlots > 32) throw new RangeError("Invalid mint pair or lifetime");
  const mints = { inputMint: address(pair.inputMint), outputMint: address(pair.outputMint) };
  if (pools && (!pools.length || pools.length > 12 || new Set(pools).size !== pools.length)) throw new RangeError("Expected one to twelve distinct pools");
  if ((await rpc.getGenesisHash().send({ abortSignal })) !== MAINNET) throw new Error("Expected Solana mainnet-beta");
  const { ids, missing } = pools ? { ids: pools.map((p) => address(p)), missing: [] } : await listings(mints, abortSignal, !!options.adaptiveFees);
  if (!ids.length) throw new Error("No pool candidates available");
  const fetchAccounts = async (keys: Address[], minContextSlot?: bigint) => {
    const result = await rpc
      .getMultipleAccounts(keys, { encoding: "base64", commitment: "confirmed", ...(minContextSlot !== undefined && { minContextSlot }) })
      .send({ abortSignal });
    abortSignal?.throwIfAborted();
    const slot = result.context.slot;
    if (typeof slot !== "bigint" || slot < (minContextSlot ?? 0n) || result.value.length !== keys.length) throw new Error("Inconsistent pool snapshot");
    return { slot, rows: result.value };
  };
  const initial = await fetchAccounts(ids);
  const rejected: { pool: Address; reason: string }[] = [];
  const parsed = await Promise.allSettled(ids.map((id, i) => layout(id, initial.rows[i]!, mints, options)));
  const candidates: Layout[] = [];
  parsed.forEach((r, i) => {
    if (r.status === "fulfilled") candidates.push(r.value);
    else rejected.push({ pool: ids[i]!, reason: r.reason instanceof Error ? r.reason.message : "Invalid pool" });
  });
  if (!candidates.length) return { contextSlot: initial.slot, pools: [] as DiscoveredPool[], rejected, missing };
  const keys = [...new Set(candidates.flatMap((s) => [s.pool, ...s.keys]))];
  if (options.token2022) keys.push(mints.inputMint, mints.outputMint);
  if (options.token2022 || candidates.some((s) => s.orca && s.adaptive)) keys.push(CLOCK);
  const { slot: contextSlot, rows } = await fetchAccounts(keys, initial.slot);
  const read = (key: Address) => rows[keys.indexOf(key)];
  const selected: DiscoveredPool[] = [];
  for (const s of candidates) {
    abortSignal?.throwIfAborted();
    try {
      const current = await layout(s.pool, read(s.pool)!, mints, options);
      if (current.keys.join() !== s.keys.join() || current.program !== s.program) throw new Error("Pool references changed");
      selected.push(venue(current, read, contextSlot, contextSlot + BigInt(ttlSlots), options));
    } catch (error) {
      rejected.push({ pool: s.pool, reason: error instanceof Error ? error.message : "Invalid liquidity" });
    }
  }
  abortSignal?.throwIfAborted();
  return { contextSlot, pools: selected.slice(0, 6), rejected, missing };
}
