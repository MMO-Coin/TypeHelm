// showcase/mainnet/raydium-cp-swap against Raydium CP-Swap as deployed on mainnet (test/programs/raydium_cp_swap.so). Both run in
// their own LiteSVM under the same program id with the same clock. Mints and token accounts are made by the same
// token-program instructions in both; the program's own accounts (the AmmConfig, a pool and its observation account)
// are written in both as the original lays them out, since creating a config needs Raydium's admin key. Every
// transaction must then have the same outcome, the same account bytes and the same events ("Program data:" lines).
import { getCreateAccountInstruction } from "@solana-program/system";
import * as token from "@solana-program/token";
import * as t22 from "@solana-program/token-2022";
import {
  type Address,
  type Instruction,
  type KeyPairSigner,
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  signTransaction,
  getCompiledTransactionMessageDecoder,
  getAddressEncoder,
  lamports,
  none,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  some,
} from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM, type TransactionMetadata } from "litesvm";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  estimatePriorityFee,
  optimizeBatch,
  optimizeTransaction,
  planLookupTable,
  planNextBatch,
  planTransactionRoute,
  planSwapRoute,
  buildSplitSwap,
  planMultiDexSwap,
  planMultiHopSwap,
  planProtectedSwap,
  replaySwapCost,
  submitSwapWithRetry,
  planPrivateSwap,
  planSmartSwap,
  planAdaptiveSwap,
  JitoLandingTracker,
  JITO_DONT_FRONT,
  discoverLiquidity,
  bidBookQuote,
  constantProductQuote,
  type DexVenue,
} from "../../src/compute.js";
import * as phoenix from "./phoenix-helpers.js";
import { JITO_TIP_ACCOUNTS } from "../../src/jito.js";
import { createTestTable } from "../../test/lookup-table.js";
import { svmConnection } from "../../src/tools/svmrpc.js";
import { BN, acct, deployFile, pda, send, type Deployed } from "../../test/harness.js";

const PROGRAM = address("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
const ORIGINAL = fileURLToPath(new URL("../../test/programs/raydium_cp_swap.so", import.meta.url));
const PORT = fileURLToPath(new URL("../mainnet/raydium-cp-swap/raydium_cp_swap.ts", import.meta.url));
const TOKEN = address(token.TOKEN_PROGRAM_ADDRESS);
const TOKEN_2022 = address(t22.TOKEN_2022_PROGRAM_ADDRESS);
const MEMO = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM = address("11111111111111111111111111111111");
/** Raydium's keys that sign the admin instructions, with how many places the original's code loads each. */
const KEYS = {
  admin: [address("GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMJ"), 15],
  permissionOwner: [address("RayqjDRsNEFuPcDE4JpEScwJvwusmHYuNZ3MgET4D7U"), 2],
  shareOwner: [address("RayFfEhJHWToYRsr8sjVZZkdddBeYxyJazDitpdE7zJ"), 2],
  supportOwner: [address("Rayv2LG4tFSMizZhMP8aSUYxDPjV8qJtx2NQY9RKYZy"), 2],
  lamportsOwner: [address("RayGkhY93thaTgCv98sx1pNLgBHhJDxWUeZXp4bjmnp"), 1],
} as const;

type Result = TransactionMetadata | FailedTransactionMetadata;
type Meta = { address: Address; signer?: KeyPairSigner; writable?: boolean };

const enc = getAddressEncoder();
const key = (a: Address) => Buffer.from(enc.encode(a));
const disc = (name: string) => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
const u8 = (n: number) => Buffer.from([n]);
const u16 = (n: number) => Buffer.from(Uint16Array.of(n).buffer);
const u64 = (n: bigint) => Buffer.from(BigUint64Array.of(n).buffer);
const outcome = (r: Result) => (r instanceof FailedTransactionMetadata ? `error: ${String(r.err())}` : "ok");
const meta = (r: Result) => (r instanceof FailedTransactionMetadata ? r.meta() : r);
const events = (r: Result) =>
  meta(r)
    .logs()
    .filter((l) => l.startsWith("Program data:"));

describe("showcase/mainnet/raydium-cp-swap against Raydium CP-Swap on mainnet", () => {
  let d: Deployed;
  let original: LiteSVM;
  /** Test keys in place of Raydium's (KEYS). */
  const signers = {} as Record<keyof typeof KEYS, KeyPairSigner>;
  const cu: Record<string, [bigint, bigint]> = {};
  let eventsCompared = 0;
  let compared = 0;
  beforeAll(async () => {
    // Raydium's keys are replaced by test keys in both, so the admin instructions run too: in the original, in each place
    // its code loads a key (as four 64-bit immediates, lddw); in the port, in its source.
    const so = Buffer.from(readFileSync(ORIGINAL));
    const source = mkdtempSync(path.join(os.tmpdir(), "cp-swap-port-"));
    cpSync(path.dirname(PORT), source, { recursive: true });
    for (const [name, [raydium, sites]] of Object.entries(KEYS) as [keyof typeof KEYS, (typeof KEYS)[keyof typeof KEYS]][]) {
      signers[name] = await generateKeyPairSigner();
      const [from, to] = [key(raydium), key(signers[name].address)];
      for (let c = 0; c < 4; c++) {
        const [was, now] = [from.readBigUInt64LE(c * 8), to.readBigUInt64LE(c * 8)];
        let patched = 0;
        for (let i = 0; i + 16 <= so.length; i += 8)
          if (so[i] === 0x18 && so.readUInt32LE(i + 4) === Number(was & 0xffffffffn) && so[i + 8] === 0 && so.readUInt32LE(i + 12) === Number(was >> 32n)) {
            so.writeUInt32LE(Number(now & 0xffffffffn), i + 4);
            so.writeUInt32LE(Number(now >> 32n), i + 12);
            patched++;
          }
        expect(patched, `${name} key, part ${c}`).toBe(sites);
      }
      for (const f of readdirSync(source))
        writeFileSync(path.join(source, f), readFileSync(path.join(source, f), "utf8").replaceAll(raydium, signers[name].address));
    }
    d = await deployFile(path.join(source, path.basename(PORT)), { programId: PROGRAM });
    original = new LiteSVM();
    original.addProgram(PROGRAM, new Uint8Array(so));
    for (const s of Object.values(signers)) for (const vm of [original, d.svm]) vm.airdrop(s.address, lamports(100_000_000_000n));
    for (const vm of [original, d.svm]) {
      const clock = vm.getClock();
      clock.unixTimestamp = 1_800_000_000n;
      clock.epoch = 900n;
      vm.setClock(clock);
    }
  });
  const vms = () => [original, d.svm] as const;

  const ix = (name: string, args: Record<string, unknown>, accounts: Meta[]): Instruction => ({
    programAddress: PROGRAM,
    accounts: accounts.map((a) => ({
      address: a.address,
      role: a.signer ? (a.writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.writable ? AccountRole.WRITABLE : AccountRole.READONLY,
      ...(a.signer ? { signer: a.signer } : {}),
    })) as Instruction["accounts"],
    data: new Uint8Array(d.coder.instruction.encode(name, args)),
  });
  const funded = async () => {
    const s = await generateKeyPairSigner();
    for (const vm of vms()) vm.airdrop(s.address, lamports(100_000_000_000n));
    return s;
  };
  const bytes = (vm: LiteSVM, a: Address) => {
    const acct = vm.getAccount(a);
    return acct.exists ? `${acct.lamports} ${acct.programAddress} ${Buffer.from(acct.data).toString("hex")}` : "missing";
  };
  /** Set up in both VMs (the same instructions); must succeed in both. */
  const setup = async (payer: KeyPairSigner, ixs: Instruction[]) => {
    for (const vm of vms()) {
      const r = await send(vm, payer, ixs);
      if (r instanceof FailedTransactionMetadata) throw new Error(`setup failed: ${String(r.err())}\n${r.meta().logs().join("\n")}`);
    }
  };
  /** Send to both: the same outcome, account bytes and events. */
  const both = async (label: string, payer: KeyPairSigner, ixs: Instruction[], watch: Address[]) => {
    const [a, b] = [await send(original, payer, ixs), await send(d.svm, payer, ixs)];
    compared++;
    const logs = (r: Result) => meta(r).logs().join("\n");
    expect(outcome(b), `${label}\noriginal:\n${logs(a)}\nTypeSOL:\n${logs(b)}`).toBe(outcome(a));
    for (const w of watch) expect(bytes(d.svm, w), `${label}: ${w}`).toBe(bytes(original, w));
    if (!(a instanceof FailedTransactionMetadata)) {
      expect(events(b), `${label}: events`).toEqual(events(a));
      eventsCompared += events(a).length;
    }
    cu[label] = [meta(a).computeUnitsConsumed(), meta(b).computeUnitsConsumed()];
    return outcome(a);
  };
  const custom = (code: number) => `error: TransactionErrorInstructionError { index: 0, error: InstructionErrorCustom { code: ${code} } }`;

  /** A mint of `program` (Token-2022 with a transfer fee when `fee` is given), authority `payer`. */
  async function mint(payer: KeyPairSigner, program: Address, decimals: number, fee?: { bps: number; max: bigint }, mintSigner?: KeyPairSigner) {
    const m = mintSigner ?? (await generateKeyPairSigner());
    const feeExt = fee && {
      __kind: "TransferFeeConfig" as const,
      transferFeeConfigAuthority: payer.address,
      withdrawWithheldAuthority: payer.address,
      withheldAmount: 0n,
      olderTransferFee: { epoch: 0n, maximumFee: fee.max, transferFeeBasisPoints: fee.bps },
      newerTransferFee: { epoch: 0n, maximumFee: fee.max, transferFeeBasisPoints: fee.bps },
    };
    const space = feeExt ? t22.getMintSize([feeExt]) : 82;
    await setup(payer, [
      getCreateAccountInstruction({ payer, newAccount: m, lamports: original.minimumBalanceForRentExemption(BigInt(space)), space, programAddress: program }),
      ...(feeExt
        ? [
            t22.getInitializeTransferFeeConfigInstruction({
              mint: m.address,
              transferFeeConfigAuthority: payer.address,
              withdrawWithheldAuthority: payer.address,
              transferFeeBasisPoints: fee!.bps,
              maximumFee: fee!.max,
            }),
          ]
        : []),
      (program === TOKEN ? token.getInitializeMint2Instruction : t22.getInitializeMint2Instruction)({
        mint: m.address,
        decimals,
        mintAuthority: payer.address,
      }) as Instruction,
    ]);
    return { address: m.address, program, decimals, fee };
  }
  type MintInfo = Awaited<ReturnType<typeof mint>>;
  /** A token account of `m` owned by `owner`, holding `amount` (minted by `payer`, the mint authority). */
  async function account(payer: KeyPairSigner, m: MintInfo, owner: Address, amount: bigint) {
    const a = await generateKeyPairSigner();
    const space = m.fee ? t22.getTokenSize([{ __kind: "TransferFeeAmount", withheldAmount: 0n }]) : 165;
    const init = (m.program === TOKEN ? token.getInitializeAccount3Instruction : t22.getInitializeAccount3Instruction)({
      account: a.address,
      mint: m.address,
      owner,
    });
    const mintTo = (m.program === TOKEN ? token.getMintToInstruction : t22.getMintToInstruction)({
      mint: m.address,
      token: a.address,
      mintAuthority: payer,
      amount,
    });
    await setup(payer, [
      getCreateAccountInstruction({ payer, newAccount: a, lamports: original.minimumBalanceForRentExemption(BigInt(space)), space, programAddress: m.program }),
      init as Instruction,
      ...(amount > 0n ? [mintTo as Instruction] : []),
    ]);
    return a.address;
  }
  /** Write a program-owned account in both VMs. */
  const write = (addr: Address, data: Buffer) => {
    for (const vm of vms())
      vm.setAccount({
        address: addr,
        data: new Uint8Array(data),
        executable: false,
        lamports: lamports(vm.minimumBalanceForRentExemption(BigInt(data.length))),
        programAddress: PROGRAM,
        space: BigInt(data.length),
      });
  };

  /** A pool as the original's initialize leaves it, with `reserve0` / `reserve1` in its vaults. */
  async function pool(
    opts: {
      pair?: { admin: KeyPairSigner; m0: MintInfo; m1: MintInfo; config?: Address };
      fee0?: { bps: number; max: bigint };
      fee1?: { bps: number; max: bigint };
      /** Token-2022 mints without a transfer fee. */
      t22?: boolean;
      tradeFee?: bigint;
      status?: number;
      reserve0?: bigint;
      reserve1?: bigint;
      /** The creator fee on, at `rate`, taken as `on` says (0 the input's token, 1 token_0, 2 token_1). */
      creatorFee?: { rate: bigint; on: number };
      /** The observation ring at its last slot, with a cumulative price about to wrap. */
      ringAtEnd?: boolean;
      /** The config's share of the creator fee kept by the protocol (millionths). */
      shareRate?: bigint;
    } = {},
  ) {
    const admin = opts.pair?.admin ?? (await funded());
    const protocolOwner = await funded();
    const fundOwner = await funded();
    const [authority, authBump] = await pda(PROGRAM, ["vault_and_lp_mint_auth_seed"]);
    let m0 = opts.pair?.m0 ?? (await mint(admin, opts.fee0 || opts.t22 ? TOKEN_2022 : TOKEN, 6, opts.fee0));
    let m1 = opts.pair?.m1 ?? (await mint(admin, opts.fee1 || opts.t22 ? TOKEN_2022 : TOKEN, 9, opts.fee1));
    if (Buffer.compare(key(m0.address), key(m1.address)) > 0) [m0, m1] = [m1, m0];
    const index = opts.pair?.config ? (Buffer.from(acct(d.svm, opts.pair.config).data).readUInt16LE(10) + 1) % 60000 : Math.floor(Math.random() * 60_000);
    const [config, configBump] = await pda(PROGRAM, ["amm_config", u16(index).reverse()]);
    write(
      config,
      Buffer.concat([
        disc("AmmConfig"),
        u8(configBump),
        u8(0),
        u16(index),
        u64(opts.tradeFee ?? 2500n),
        u64(120_000n),
        u64(40_000n),
        u64(0n),
        key(protocolOwner.address),
        key(fundOwner.address),
        u64(opts.creatorFee?.rate ?? 0n),
        u64(opts.shareRate ?? 0n),
        Buffer.alloc(8 * 14),
      ]),
    );
    const [poolKey] = await pda(PROGRAM, ["pool", config, m0.address, m1.address]);
    const [lp] = await pda(PROGRAM, ["pool_lp_mint", poolKey]);
    const [observation] = await pda(PROGRAM, ["observation", poolKey]);
    // The LP mint at its PDA (its authority the pool authority), and the two vaults (accounts owned by the authority).
    const lpMint = await mint(admin, TOKEN, 9);
    const reserve0 = opts.reserve0 ?? 1_000_000_000n;
    const reserve1 = opts.reserve1 ?? 4_000_000_000_000n;
    const vault0 = await account(admin, m0, authority, reserve0);
    const vault1 = await account(admin, m1, authority, reserve1);
    const liquidity = BigInt(Math.floor(Math.sqrt(Number(reserve0) * Number(reserve1))));
    // Move the LP mint's bytes to its PDA with the pool authority as mint authority and the supply minted so far.
    for (const vm of vms()) {
      const src = acct(vm, lpMint.address);
      const data = Buffer.from(src.data);
      data.set(Buffer.concat([u8(1), u8(0), u8(0), u8(0), key(authority)]), 0); // mint_authority: Some(authority)
      data.writeBigUInt64LE(liquidity, 36); // supply
      vm.setAccount({
        address: lp,
        data: new Uint8Array(data),
        executable: false,
        lamports: lamports(src.lamports),
        programAddress: TOKEN,
        space: BigInt(data.length),
      });
    }
    const pv = Buffer.concat([
      disc("PoolState"),
      key(config),
      key(admin.address),
      key(vault0),
      key(vault1),
      key(lp),
      key(m0.address),
      key(m1.address),
      key(m0.program),
      key(m1.program),
      key(observation),
      u8(authBump),
      u8(opts.status ?? 0),
      u8(9),
      u8(m0.decimals),
      u8(m1.decimals),
      u64(liquidity),
      u64(0n),
      u64(0n),
      u64(0n),
      u64(0n),
      u64(0n), // open_time
      u64(900n),
      u8(opts.creatorFee?.on ?? 0),
      u8(opts.creatorFee ? 1 : 0),
      Buffer.alloc(6),
      u64(0n),
      u64(0n),
      Buffer.alloc(8 * 28),
    ]);
    write(poolKey, pv);
    const ring = Buffer.alloc(40 * 100);
    let lastUpdate = 0n;
    if (opts.ringAtEnd) {
      // Slot 99 written 100 s ago, its cumulative token_0 price 10 below u128::MAX: the next point wraps both.
      lastUpdate = original.getClock().unixTimestamp - 100n;
      ring.writeBigUInt64LE(lastUpdate, 99 * 40);
      ring.writeBigUInt64LE(2n ** 64n - 10n, 99 * 40 + 8);
      ring.writeBigUInt64LE(2n ** 64n - 1n, 99 * 40 + 16);
      ring.writeBigUInt64LE(5n, 99 * 40 + 24);
    }
    write(
      observation,
      Buffer.concat([
        disc("ObservationState"),
        u8(opts.ringAtEnd ? 1 : 0),
        u16(opts.ringAtEnd ? 99 : 0),
        key(poolKey),
        ring,
        u64(lastUpdate),
        Buffer.alloc(24),
      ]),
    );
    return { admin, protocolOwner, fundOwner, authority, config, pool: poolKey, lp, observation, m0, m1, vault0, vault1, liquidity };
  }
  type Pool = Awaited<ReturnType<typeof pool>>;

  /** A trader holding both tokens and an LP account. */
  async function trader(p: Pool, amount0 = 50_000_000n, amount1 = 200_000_000_000n, signer?: KeyPairSigner) {
    const t = signer ?? (await funded());
    const a0 = await account(p.admin, p.m0, t.address, amount0);
    const a1 = await account(p.admin, p.m1, t.address, amount1);
    const lp = await account(p.admin, { address: p.lp, program: TOKEN, decimals: 9, fee: undefined }, t.address, 0n);
    return { signer: t, a0, a1, lp };
  }
  type Trader = Awaited<ReturnType<typeof trader>>;

  const swap = (name: "swap_base_input" | "swap_base_output", p: Pool, t: Trader, zeroForOne: boolean, x: bigint, y: bigint) => {
    const [inM, outM] = zeroForOne ? [p.m0, p.m1] : [p.m1, p.m0];
    const [inA, outA] = zeroForOne ? [t.a0, t.a1] : [t.a1, t.a0];
    const [inV, outV] = zeroForOne ? [p.vault0, p.vault1] : [p.vault1, p.vault0];
    const args =
      name === "swap_base_input"
        ? { amount_in: new BN(x.toString()), minimum_amount_out: new BN(y.toString()) }
        : { max_amount_in: new BN(x.toString()), amount_out: new BN(y.toString()) };
    return ix(name, args, [
      { address: t.signer.address, signer: t.signer },
      { address: p.authority },
      { address: p.config },
      { address: p.pool, writable: true },
      { address: inA, writable: true },
      { address: outA, writable: true },
      { address: inV, writable: true },
      { address: outV, writable: true },
      { address: inM.program },
      { address: outM.program },
      { address: inM.address },
      { address: outM.address },
      { address: p.observation, writable: true },
    ]);
  };
  const liquidity = (name: "deposit" | "withdraw", p: Pool, t: Trader, lpAmount: bigint, a: bigint, b: bigint) => {
    const args =
      name === "deposit"
        ? { lp_token_amount: new BN(lpAmount.toString()), maximum_token_0_amount: new BN(a.toString()), maximum_token_1_amount: new BN(b.toString()) }
        : { lp_token_amount: new BN(lpAmount.toString()), minimum_token_0_amount: new BN(a.toString()), minimum_token_1_amount: new BN(b.toString()) };
    return ix(name, args, [
      { address: t.signer.address, signer: t.signer },
      { address: p.authority },
      { address: p.pool, writable: true },
      { address: t.lp, writable: true },
      { address: t.a0, writable: true },
      { address: t.a1, writable: true },
      { address: p.vault0, writable: true },
      { address: p.vault1, writable: true },
      { address: TOKEN },
      { address: TOKEN_2022 },
      { address: p.m0.address },
      { address: p.m1.address },
      { address: p.lp, writable: true },
      ...(name === "withdraw" ? [{ address: MEMO }] : []),
    ]);
  };
  const watchAll = (p: Pool, t: Trader) => [p.pool, p.observation, p.vault0, p.vault1, p.lp, t.a0, t.a1, t.lp];

  it("compares automatic Raydium and Phoenix fills with direct trades and fixed splits", async () => {
    const sample = JSON.parse(readFileSync(new URL("../../test/fixtures/transactions/mainnet-swap-routes.json", import.meta.url), "utf8"));
    const row = sample.routes[0];
    const admin = await funded();
    const signers = [await generateKeyPairSigner(), await generateKeyPairSigner()].sort((a, b) => Buffer.compare(key(a.address), key(b.address)));
    const m0 = await mint(admin, TOKEN, 9, undefined, signers[0]!);
    const m1 = await mint(admin, TOKEN, 6, undefined, signers[1]!);
    const p = await pool({
      pair: { admin, m0, m1 },
      tradeFee: BigInt(row.tradeFeeMillionths),
      reserve0: BigInt(row.reserveWSOL),
      reserve1: BigInt(row.reserveUSDC),
    });
    const other = sample.routes[2];
    const second = await pool({
      pair: p,
      tradeFee: BigInt(other.tradeFeeMillionths),
      reserve0: BigInt(other.reserveWSOL),
      reserve1: BigInt(other.reserveUSDC),
    });
    const t = await trader(p);
    const maker = await trader(p);
    const market = (await generateKeyPairSigner()).address;
    const m: phoenix.Market = {
      market,
      authority: admin,
      baseMint: m1.address,
      quoteMint: m0.address,
      bids: 512,
      seats: 128,
      baseVault: await phoenix.vaultAddress(market, m1.address),
      quoteVault: await phoenix.vaultAddress(market, m0.address),
    };
    const participant = async (user: Trader): Promise<phoenix.Trader> => ({
      key: user.signer,
      seat: await phoenix.seatAddress(market, user.signer.address),
      base: user.a1,
      quote: user.a0,
    });
    const provider = await participant(maker),
      taker = await participant(t);
    // The Raydium reserves are from the pinned snapshot. Phoenix depth is a controlled local book.
    const bids = [
      { baseLots: 373n, quoteLotsPerBaseLot: 16420n },
      { baseLots: 2000n, quoteLotsPerBaseLot: 15800n },
    ];
    const vm = LiteSVM.fromBytes(original.toBytes()).withSigverify(true);
    vm.addProgram(phoenix.PROGRAM, new Uint8Array(readFileSync(phoenix.ORIGINAL)));
    const space = BigInt(phoenix.marketSize(m.bids, m.seats));
    vm.setAccount({
      address: market,
      programAddress: phoenix.PROGRAM,
      lamports: lamports(vm.minimumBalanceForRentExemption(space)),
      space,
      executable: false,
      data: new Uint8Array(Number(space)),
    });
    const setupIx = async (signer: KeyPairSigner, instruction: Instruction) => {
      const result = await send(vm, signer, [instruction]);
      expect(outcome(result), meta(result).logs().join("\n")).toBe("ok");
    };
    await setupIx(admin, phoenix.ix.initializeMarket(m, phoenix.initParams({ quoteLotsPerQuoteUnit: 1_000_000_000n, takerFeeBps: 10 }, admin.address)));
    await setupIx(admin, phoenix.ix.changeMarketStatus(m, 1));
    await setupIx(provider.key, phoenix.ix.requestSeat(m, provider));
    await setupIx(admin, phoenix.ix.changeSeatStatus(m, provider.seat, 1));
    for (const level of bids)
      await setupIx(
        provider.key,
        phoenix.ix.placeLimitOrder(
          m,
          provider,
          phoenix.orderPacket({
            kind: "PostOnly",
            side: 0,
            priceInTicks: level.quoteLotsPerBaseLot,
            numBaseLots: level.baseLots,
          }),
        ),
      );
    const state = vm.toBytes();
    const { rpc } = svmConnection(vm, { includeTokenBalances: true });
    const latest = rpc.getLatestBlockhash,
      simulate = rpc.simulateTransaction,
      context = { slot: BigInt(sample.contextSlot) };
    // Apply the same captured fee history to each venue for a controlled comparison.
    Object.assign(rpc, {
      getLatestBlockhash: () => ({ send: async () => ({ ...(await latest().send()), context }) }),
      simulateTransaction: (...args: Parameters<typeof simulate>) => ({ send: async () => ({ ...(await simulate(...args).send()), context }) }),
      getRecentPrioritizationFees: () => ({
        send: async () => row.slotMinimums.map(([s, price]: [number, string]) => ({ slot: BigInt(s), prioritizationFee: BigInt(price) })),
      }),
      getFeeForMessage: (encoded: string) => ({
        send: async () => {
          const msg = getCompiledTransactionMessageDecoder().decode(Buffer.from(encoded, "base64"));
          if (msg.version !== 0) throw new Error("Expected v0");
          const budget = msg.instructions.filter((i) => msg.staticAccounts[i.programAddressIndex] === "ComputeBudget111111111111111111111111111111");
          const limit = Buffer.from(budget.find((i) => i.data?.[0] === 2)!.data!).readUInt32LE(1);
          const price = budget.find((i) => i.data?.[0] === 3);
          const bid = price ? Buffer.from(price.data!).readBigUInt64LE(1) : 0n;
          return { context, value: 5000n * BigInt(msg.header.numSignerAccounts) + (BigInt(limit) * bid + 999999n) / 1000000n };
        },
      }),
    });
    const common = { inputMint: m1.address, outputMint: m0.address, expiresAtSlot: context.slot + 4n };
    const amm: DexVenue = {
      ...common,
      id: "Raydium",
      programAddress: PROGRAM,
      quote: constantProductQuote(BigInt(row.reserveUSDC), BigInt(row.reserveWSOL), BigInt(row.tradeFeeMillionths)),
      build: (input, min) => swap("swap_base_input", p, t, false, input, min),
    };
    const alternative: DexVenue = {
      ...amm,
      id: "Raydium-2",
      quote: constantProductQuote(BigInt(other.reserveUSDC), BigInt(other.reserveWSOL), BigInt(other.tradeFeeMillionths)),
      build: (input, min) => swap("swap_base_input", second, t, false, input, min),
    };
    const book: DexVenue = {
      ...common,
      id: "Phoenix",
      programAddress: phoenix.PROGRAM,
      inputStep: 1000n,
      quote: bidBookQuote(bids, 1000n, 1n, 10n),
      build: (input, min) =>
        phoenix.ix.swap(
          m,
          taker,
          phoenix.orderPacket({
            kind: "ImmediateOrCancel",
            side: 1,
            numBaseLots: input / 1000n,
            minBaseLotsToFill: input / 1000n,
            minQuoteLotsToFill: min,
          }),
        ),
    };
    const run = async (instructions: readonly Instruction[], amountIn: bigint) => {
      const chain = LiteSVM.fromBytes(state).withSigverify(true);
      const balance = (a: Address) => Buffer.from(acct(chain, a).data).readBigUInt64LE(64);
      const start = chain.getBalance(t.signer.address)!,
        input = balance(t.a1),
        output = balance(t.a0);
      const receipt = await send(chain, t.signer, [...instructions]);
      expect(outcome(receipt)).toBe("ok");
      expect(input - balance(t.a1)).toBe(amountIn);
      const fee = start - chain.getBalance(t.signer.address)!;
      return { fee, net: balance(t.a0) - output - fee };
    };
    for (const amountIn of [100_000n, 380_000n, 500_000n, 1_000_000n]) {
      const minimumAmountOut = amountIn * 15n;
      const intent = {
        owner: t.signer.address,
        source: t.a1,
        destination: t.a0,
        amountIn,
        minimumAmountOut,
        inputMint: m1.address,
        outputMint: m0.address,
        outputValue: { lamports: 1n, units: 1n },
      };
      const leg = (venue: DexVenue) => (input: bigint, min: bigint) => [venue.build(input, min)];
      const baseline = [amm, book].map((v) => ({ id: v.id, additionalCostLamports: 0n, instructions: leg(v)(amountIn, minimumAmountOut) }));
      for (const share of [5000, 7500, 8000, 9000])
        baseline.push({ id: "fixed-" + share, additionalCostLamports: 0n, instructions: buildSplitSwap(intent, share, leg(amm), leg(book)) });
      for (const minMicroLamportsPerCU of [0n, 282194n]) {
        const options = { maxPriorityFeeLamports: 100_000n, minMicroLamportsPerCU };
        const fixed = await planSwapRoute(rpc, t.signer, baseline, intent, options);
        const auto = await planMultiDexSwap(rpc, t.signer, [amm, book], intent, options);
        expect(fixed.quotes).toHaveLength(6);
        expect(auto.quotes).toHaveLength(3);
        const direct = auto.quotes.find((q) => q.allocations.length === 1)!;
        for (const q of auto.quotes) expect(q.allocations.reduce((n, a) => n + a.estimatedAmountOut, 0n)).toBe(q.amountOut);
        const before = await run(fixed.plan.instructions, amountIn),
          after = await run(auto.plan.instructions, amountIn);
        expect(after.net).toBe(auto.selected.netOutputLamports);
        expect(after.fee).toBe(auto.selected.transactionFeeLamports);
        expect(before.net).toBe(fixed.selected.netOutputLamports);
        expect(after.net).toBeGreaterThanOrEqual(before.net);
        const gross = auto.quotes.reduce((best, q) => (best.amountOut > q.amountOut ? best : q));
        expect(after.net).toBeGreaterThanOrEqual(gross.netOutputLamports);
        if (amountIn === 1_000_000n || amountIn === 500_000n) {
          const venues = [amm, book, alternative];
          const two = await planMultiDexSwap(rpc, t.signer, venues, intent, options);
          const three = await planMultiDexSwap(rpc, t.signer, venues, intent, { ...options, maxLegs: 3 });
          expect(two.quotes.every((q) => q.allocations.length <= 2)).toBe(true);
          expect(three.quotes.some((q) => q.allocations.length === 3)).toBe(true);
          const a = await run(two.plan.instructions, amountIn),
            b = await run(three.plan.instructions, amountIn);
          expect(b.net).toBeGreaterThanOrEqual(a.net);
          expect(b.net).toEqual(three.selected.netOutputLamports);
          expect(b.fee).toEqual(three.selected.transactionFeeLamports);
          if (minMicroLamportsPerCU === 0n) expect(three.selected.allocations.length).toBe(3);
          console.log(
            "Three-way replay",
            JSON.stringify({
              amountIn: Number(amountIn),
              bid: Number(minMicroLamportsPerCU),
              legs: three.selected.allocations.map((l) => [l.venue, Number(l.amountIn)]),
              pairNet: Number(a.net),
              net: Number(b.net),
              pairFee: Number(a.fee),
              fee: Number(b.fee),
              bytes: three.plan.wireBytes,
            }),
          );
        }
        console.log(
          "Multi-DEX replay",
          JSON.stringify({
            input: Number(amountIn),
            bid: Number(minMicroLamportsPerCU),
            legs: auto.selected.allocations.map((a) => [a.venue, Number(a.amountIn)]),
            fixed: fixed.selected.id,
            fee: Number(after.fee),
            fixedFee: Number(before.fee),
            net: Number(after.net),
            fixedNet: Number(before.net),
            bestDirectNet: Number(direct.netOutputLamports),
            grossWinnerFee: Number(gross.transactionFeeLamports),
            grossWinnerNet: Number(gross.netOutputLamports),
            bytes: auto.plan.wireBytes,
          }),
        );
      }
    }
  });

  function feeFor(context: { slot: bigint }) {
    return (encoded: string) => ({
      send: async () => {
        const msg = getCompiledTransactionMessageDecoder().decode(Buffer.from(encoded, "base64"));
        if (msg.version !== 0) throw new Error("Expected v0");
        const budget = msg.instructions.filter((ix) => msg.staticAccounts[ix.programAddressIndex] === "ComputeBudget111111111111111111111111111111");
        const limit = Buffer.from(budget.find((ix) => ix.data?.[0] === 2)!.data!).readUInt32LE(1);
        const price = budget.find((ix) => ix.data?.[0] === 3);
        const bid = price ? Buffer.from(price.data!).readBigUInt64LE(1) : 0n;
        return { context, value: 5000n * BigInt(msg.header.numSignerAccounts) + (BigInt(limit) * bid + 999999n) / 1000000n };
      },
    });
  }

  it("replays finalized WSOL/USDC swap legs and verifies paid compute savings in both VMs", async () => {
    const history = JSON.parse(readFileSync(new URL("../../test/fixtures/transactions/mainnet-swap-replays.json", import.meta.url), "utf8")) as {
      genesis: string;
      program: string;
      rows: {
        signature: string;
        slot: number;
        pool: string;
        zeroForOne: boolean;
        reserveIn: string;
        reserveOut: string;
        amountIn: string;
        amountOut: string;
        minimumOut: string;
        tradeFee: string;
        tradeFeeMillionths: number;
        signatures: number;
        fee: number;
        units: number;
        unitLimit: number | null;
        microLamportsPerCU: string;
      }[];
    };
    expect(history.genesis).toBe("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
    expect(history.program).toBe(PROGRAM);
    expect(history.rows.length).toBeGreaterThan(0);
    expect(new Set(history.rows.map((r) => r.signature)).size).toBe(history.rows.length);
    const admin = await funded();
    const signers = [await generateKeyPairSigner(), await generateKeyPairSigner()].sort((a, b) => Buffer.compare(key(a.address), key(b.address)));
    const m0 = await mint(admin, TOKEN, 9, undefined, signers[0]!);
    const m1 = await mint(admin, TOKEN, 6, undefined, signers[1]!);
    let pair: { admin: KeyPairSigner; m0: MintInfo; m1: MintInfo; config?: Address } = { admin, m0, m1 };
    for (const row of history.rows) {
      const forward = row.zeroForOne,
        amountIn = BigInt(row.amountIn),
        amountOut = BigInt(row.amountOut),
        price = BigInt(row.microLamportsPerCU);
      const x = BigInt(row.reserveIn),
        y = BigInt(row.reserveOut),
        rate = BigInt(row.tradeFeeMillionths);
      const p = await pool({ pair, tradeFee: rate, reserve0: forward ? x : y, reserve1: forward ? y : x });
      pair = p;
      const t = await trader(p, forward ? amountIn : 0n, forward ? 0n : amountIn);
      const input = forward ? t.a0 : t.a1,
        output = forward ? t.a1 : t.a0;
      const slot = BigInt(row.slot),
        context = { slot };
      const quote = constantProductQuote(x, y, rate);
      expect(quote(amountIn)).toBe(amountOut);
      expect((amountIn * rate + 999999n) / 1000000n).toBe(BigInt(row.tradeFee));
      const intent = {
        owner: t.signer.address,
        source: input,
        destination: output,
        inputMint: forward ? m0.address : m1.address,
        outputMint: forward ? m1.address : m0.address,
        amountIn,
        minimumAmountOut: BigInt(row.minimumOut) || 1n,
        outputValue: { lamports: 1n, units: 1n },
      };
      const venue: DexVenue = {
        id: row.pool,
        programAddress: PROGRAM,
        inputMint: intent.inputMint,
        outputMint: intent.outputMint,
        validFromSlot: slot,
        expiresAtSlot: slot + 8n,
        quote,
        build: (a, min) => swap("swap_base_input", p, t, forward, a, min),
      };
      const receipt = replaySwapCost({
        feeLamports: BigInt(row.fee),
        signatures: row.signatures,
        unitsConsumed: row.units,
        unitLimit: row.unitLimit,
        microLamportsPerCU: price,
      });
      async function execute(vm: LiteSVM, optimizeComputeMargin: boolean) {
        const chain = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
        const { rpc } = svmConnection(chain, { includeTokenBalances: true });
        const latest = rpc.getLatestBlockhash,
          simulate = rpc.simulateTransaction;
        Object.assign(rpc, {
          getLatestBlockhash: () => ({ send: async () => ({ ...(await latest().send()), context }) }),
          simulateTransaction: (...args: Parameters<typeof simulate>) => ({ send: async () => ({ ...(await simulate(...args).send()), context }) }),
          getSlot: () => ({ send: async () => slot }),
          getBlockHeight: () => ({ send: async () => 100n }),
          getRecentPrioritizationFees: () => ({
            send: async () => Array.from({ length: 10 }, (_, i) => ({ slot: slot - BigInt(i), prioritizationFee: price })),
          }),
          getFeeForMessage: feeFor(context),
        });
        const result = await planProtectedSwap(rpc, t.signer, { kind: "split", venues: [venue] }, intent, {
          quotes: [{ slot, amountOut }],
          maxSlippageBps: 30,
          maxPriorityFeeLamports: 1000000n,
          optimizeComputeMargin,
        });
        const checked = await result.preflight();
        expect(checked.amountOut).toBe(amountOut);
        expect(result.plan.microLamportsPerCU).toBe(price);
        const tx = await signTransaction([t.signer.keyPair], checked.transaction);
        const start = chain.getBalance(t.signer.address)!;
        const sent = chain.sendTransaction(tx);
        expect(outcome(sent), meta(sent).logs().slice(-4).join(" ")).toBe("ok");
        const paid = start - chain.getBalance(t.signer.address)!;
        expect(paid).toBe(result.selected.transactionFeeLamports);
        expect(Buffer.from(acct(chain, input).data).readBigUInt64LE(64)).toBe(0n);
        expect(Buffer.from(acct(chain, output).data).readBigUInt64LE(64)).toBe(amountOut);
        return {
          paid: Number(paid),
          limit: result.plan.unitLimit,
          units: result.plan.unitsConsumed,
          saved: Number(result.plan.computeSavings?.lamports ?? 0n),
        };
      }
      async function compare(vm: LiteSVM) {
        const baseline = await execute(vm, false),
          optimized = await execute(vm, true);
        expect(optimized.paid).toBeLessThanOrEqual(baseline.paid);
        expect(baseline.paid - optimized.paid).toBe(optimized.saved);
        expect(optimized.units).toBe(baseline.units);
        return { baseline, optimized };
      }
      const reference = await compare(original),
        port = await compare(d.svm);
      console.log(
        "Receipt replay",
        JSON.stringify({
          slot: row.slot,
          paid: row.fee,
          standard: Number(receipt.standard.feeLamports),
          optimized: Number(receipt.optimized.feeLamports),
          reference,
          port,
        }),
      );
    }
  }, 120000);

  it("ranks exact-input swaps using captured mainnet reserves and local fee samples", async () => {
    const sample = JSON.parse(readFileSync(new URL("../../test/fixtures/transactions/mainnet-swap-routes.json", import.meta.url), "utf8")) as {
      genesis: string;
      program: string;
      contextSlot: number;
      routes: { pool: string; locked: string[]; tradeFeeMillionths: number; reserveWSOL: string; reserveUSDC: string; slotMinimums: [number, string][] }[];
      split: { locked: string[]; slotMinimums: [number, string][] };
    };
    expect(sample.genesis).toBe("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
    expect(sample.program).toBe(PROGRAM);
    expect(sample.routes).toHaveLength(4);
    expect(sample.split.locked).toEqual([...sample.routes[0]!.locked, ...sample.routes[2]!.locked]);
    // The snapshot supplies reserves and fee parameters. Trade locally issued tokens with the same decimals.
    const admin = await funded();
    const signers = [await generateKeyPairSigner(), await generateKeyPairSigner()].sort((a, b) => Buffer.compare(key(a.address), key(b.address)));
    const m0 = await mint(admin, TOKEN, 9, undefined, signers[0]!);
    const m1 = await mint(admin, TOKEN, 6, undefined, signers[1]!);
    const pools: Pool[] = [];
    for (const row of sample.routes) {
      pools.push(
        await pool({
          pair: pools.at(-1) ?? { admin, m0, m1 },
          tradeFee: BigInt(row.tradeFeeMillionths),
          reserve0: BigInt(row.reserveWSOL),
          reserve1: BigInt(row.reserveUSDC),
        }),
      );
    }
    const t = await trader(pools[0]!);
    const state = d.svm.toBytes();
    const reference = original.toBytes();
    const { rpc } = svmConnection(LiteSVM.fromBytes(state).withSigverify(true), { includeTokenBalances: true });
    const context = { slot: BigInt(sample.contextSlot) };
    const latest = rpc.getLatestBlockhash,
      simulate = rpc.simulateTransaction;
    Object.assign(rpc, {
      getLatestBlockhash: () => ({ send: async () => ({ ...(await latest().send()), context }) }),
      simulateTransaction: (...args: Parameters<typeof simulate>) => ({ send: async () => ({ ...(await simulate(...args).send()), context }) }),
      getRecentPrioritizationFees: (keys: Address[]) => ({
        send: async () => {
          const matches = pools.flatMap((p, i) => (keys.includes(p.pool) ? [i] : []));
          for (const index of matches) {
            const p = pools[index]!;
            expect(keys).toEqual(expect.arrayContaining([t.signer.address, p.vault0, p.vault1, p.observation, t.a0, t.a1]));
          }
          if (matches.length > 1) expect(matches).toEqual([0, 2]);
          const row = matches.length === 1 ? sample.routes[matches[0]!]! : sample.split;
          return row.slotMinimums.map(([slot, fee]) => ({ slot: BigInt(slot), prioritizationFee: BigInt(fee) }));
        },
      }),
      getFeeForMessage: feeFor(context),
    });
    for (const amountIn of [10_000n, 100_000n, 500_000n, 1_000_000n]) {
      const minimumAmountOut = amountIn * 15n;
      const routes = pools.map((p, i) => ({
        id: sample.routes[i]!.pool,
        additionalCostLamports: 0n,
        instructions: [swap("swap_base_input", p, t, false, amountIn, minimumAmountOut)],
      }));
      const settings = { maxPriorityFeeLamports: 5000n, maxTransactionFeeLamports: 10000n };
      const intent = {
        owner: t.signer.address,
        source: t.a1,
        destination: t.a0,
        inputMint: m1.address,
        outputMint: m0.address,
        amountIn,
        minimumAmountOut,
        outputValue: { lamports: 1n, units: 1n },
      };
      const before = await planTransactionRoute(rpc, t.signer, routes, settings);
      const leg = (p: Pool) => (amount: bigint, min: bigint) => [swap("swap_base_input", p, t, false, amount, min)];
      for (const share of [5000, 7500, 8000, 9000]) {
        routes.push({ id: "split-" + share, additionalCostLamports: 0n, instructions: buildSplitSwap(intent, share, leg(pools[0]!), leg(pools[2]!)) });
      }
      const after = await planSwapRoute(rpc, t.signer, routes, intent, settings);
      expect(after.quotes).toHaveLength(routes.length);
      const run = async (snapshot: Uint8Array, instructions: readonly Instruction[]) => {
        const chain = LiteSVM.fromBytes(snapshot).withSigverify(true);
        const amount = (a: Address) => Buffer.from(acct(chain, a).data).readBigUInt64LE(64);
        const start = chain.getBalance(t.signer.address)!,
          input = amount(t.a1),
          out = amount(t.a0);
        expect(outcome(await send(chain, t.signer, [...instructions]))).toBe("ok");
        expect(input - amount(t.a1)).toBe(amountIn);
        const fee = start - chain.getBalance(t.signer.address)!,
          output = amount(t.a0) - out;
        return { fee, output, net: output - fee };
      };
      const a = await run(state, before.plan.instructions);
      const b = await run(state, after.plan.instructions);
      expect(b.net).toBe(after.selected.netOutputLamports);
      expect(b.net).toBeGreaterThanOrEqual(a.net);
      for (const r of routes) {
        const quote = after.quotes.find((q) => q.id === r.id)!;
        const actual = await run(reference, r.instructions);
        expect(actual.output).toBe(quote.amountOut);
        expect(actual.output - quote.transactionFeeLamports).toBeLessThanOrEqual(b.net);
      }
      const single = after.quotes.find((q) => !q.id.startsWith("split-"))!;
      // Compare the automatic search with Phase 47's four fixed ratios on the same captured pair.
      const venues = [0, 2].map((i): DexVenue => {
        const row = sample.routes[i]!;
        return {
          id: row.pool,
          programAddress: PROGRAM,
          inputMint: m1.address,
          outputMint: m0.address,
          expiresAtSlot: context.slot + 4n,
          quote: constantProductQuote(BigInt(row.reserveUSDC), BigInt(row.reserveWSOL), BigInt(row.tradeFeeMillionths)),
          build: (input, min) => swap("swap_base_input", pools[i]!, t, false, input, min),
        };
      });
      const auto = await planMultiDexSwap(rpc, t.signer, venues, intent, settings);
      const verified = await run(state, auto.plan.instructions);
      expect(verified.net).toBe(auto.selected.netOutputLamports);
      expect(verified.net).toBeGreaterThanOrEqual(b.net);
      console.log(
        "Auto pair replay",
        JSON.stringify({
          input: Number(amountIn),
          fixedNet: Number(b.net),
          autoNet: Number(verified.net),
          legs: auto.selected.allocations.map((l) => Number(l.amountIn)),
          fee: Number(verified.fee),
        }),
      );
      // A stress scenario only. Apply the highest observed slot minimum to all candidates
      // to check whether the split still pays for its extra compute at a higher bid.
      const high = sample.routes.flatMap((r) => r.slotMinimums).reduce((max, [, price]) => (BigInt(price) > max ? BigInt(price) : max), 0n);
      if (high > 0n) {
        const stress = { ...settings, minMicroLamportsPerCU: high, maxPriorityFeeLamports: 100_000n, maxTransactionFeeLamports: 105_000n };
        const full = await planSwapRoute(rpc, t.signer, routes, intent, stress);
        const gross = await planSwapRoute(
          rpc,
          t.signer,
          routes.filter((r) => r.id === after.selected.id),
          intent,
          stress,
        );
        const paid = await run(state, full.plan.instructions);
        const fixed = await run(state, gross.plan.instructions);
        expect(paid.net).toBe(full.selected.netOutputLamports);
        expect(fixed.net).toBe(gross.selected.netOutputLamports);
        expect(paid.net).toBeGreaterThanOrEqual(fixed.net);
        console.log(
          "CP-Swap high bid",
          JSON.stringify({
            input: Number(amountIn),
            price: String(high),
            fixedRoute: gross.selected.id,
            selected: full.selected.id,
            fixedFee: Number(fixed.fee),
            selectedFee: Number(paid.fee),
            netGain: Number(paid.net - fixed.net),
          }),
        );
      }
      console.log(
        "CP-Swap mainnet replay",
        JSON.stringify({
          input: Number(amountIn),
          before: before.selected.id,
          after: after.selected.id,
          beforeFee: Number(a.fee),
          afterFee: Number(b.fee),
          beforeOutput: Number(a.output),
          afterOutput: Number(b.output),
          netGain: Number(b.net - a.net),
          bestSingleNet: Number(single.netOutputLamports),
          gainVsBestSingle: Number(b.net - single.netOutputLamports),
          units: after.plan.unitsConsumed,
        }),
      );
    }
  });

  it("preflights the protected message and blocks a stale quote before a fee-paying failure", async () => {
    const p = await pool({ reserve0: 1_000_000_000n, reserve1: 1_000_000_000n });
    const t = await trader(p);
    const vm = LiteSVM.fromBytes(d.svm.toBytes()).withSigverify(true);
    const { rpc } = svmConnection(vm, { includeTokenBalances: true });
    const context = { slot: 100n };
    const latest = rpc.getLatestBlockhash,
      simulate = rpc.simulateTransaction;
    Object.assign(rpc, {
      getGenesisHash: () => ({ send: async () => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }),
      getLatestBlockhash: () => ({ send: async () => ({ ...(await latest().send()), context }) }),
      simulateTransaction: (...args: Parameters<typeof simulate>) => ({ send: async () => ({ ...(await simulate(...args).send()), context }) }),
      getSlot: () => ({ send: async () => context.slot }),
      getBlockHeight: () => ({ send: async () => 100n }),
      getRecentPrioritizationFees: () => ({ send: async () => Array.from({ length: 40 }, (_, i) => ({ slot: 100n - BigInt(i), prioritizationFee: 0n })) }),
      getFeeForMessage: () => ({ send: async () => ({ context, value: 5000n }) }),
    });
    const intent = {
      owner: t.signer.address,
      source: t.a0,
      destination: t.a1,
      inputMint: p.m0.address,
      outputMint: p.m1.address,
      amountIn: 1_000_000n,
      minimumAmountOut: 950_000n,
      outputValue: { lamports: 1n, units: 1n },
    };
    const venue: DexVenue = {
      id: "cp-swap",
      programAddress: PROGRAM,
      inputMint: intent.inputMint,
      outputMint: intent.outputMint,
      validFromSlot: 98n,
      expiresAtSlot: 110n,
      quote: constantProductQuote(1_000_000_000n, 1_000_000_000n, 2500n),
      build: (input, min) => swap("swap_base_input", p, t, true, input, min),
    };
    const reference = venue.quote(intent.amountIn)!;
    const settings = {
      maxPriorityFeeLamports: 0n,
      maxTransactionFeeLamports: 5000n,
      maxSlippageBps: 50,
      quotes: [
        { slot: 98n, amountOut: reference + 900n },
        { slot: 99n, amountOut: reference + 600n },
        { slot: 100n, amountOut: reference },
      ],
    };
    const base = await planMultiDexSwap(rpc, t.signer, [venue], intent, settings);
    const protectedPlan = await planProtectedSwap(rpc, t.signer, { kind: "split", venues: [venue] }, intent, settings);
    const checked = await protectedPlan.preflight();
    expect(checked.amountOut).toBe(reference);
    expect(protectedPlan.protection.expiresAtSlot).toBe(106n);
    expect(protectedPlan.protection.toleranceBps).toBe(12);
    const decoded = getCompiledTransactionMessageDecoder().decode(checked.transaction.messageBytes);
    expect(decoded.staticAccounts).toContain(JITO_DONT_FRONT);
    const signed = await signTransaction([t.signer.keyPair], checked.transaction);
    const before = vm.getBalance(t.signer.address)!;
    const fresh = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
    expect(outcome(fresh.sendTransaction(signed))).toBe("ok");
    expect(before - fresh.getBalance(t.signer.address)!).toBe(checked.transactionFeeLamports);
    const balance = (chain: LiteSVM, id: Address) => Buffer.from(acct(chain, id).data).readBigUInt64LE(64);
    expect(balance(fresh, t.a1) - balance(vm, t.a1)).toBe(checked.amountOut);
    // Exercise the real transfer and swap atomically in LiteSVM, without contacting a relay.
    const tipFloor = { timestampMs: Date.now(), lamports: { 25: 1200n, 50: 3000n, 75: 5000n, 95: 10000n, 99: 20000n } };
    const bundled = async (tipPercentile: 25 | 95) => {
      const route = await planPrivateSwap(rpc, t.signer, { kind: "split", venues: [venue] }, intent, {
        ...settings,
        cluster: "mainnet",
        tipFloor,
        tipPercentile,
        maxTotalCostLamports: 15000n,
        maxTipLamports: 10000n,
      });
      const simulated = await route.preflight();
      const tx = await signTransaction([t.signer.keyPair], simulated.transaction);
      const chain = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
      const prior = chain.getBalance(route.tip.account)!;
      expect(outcome(chain.sendTransaction(tx))).toBe("ok");
      const cost = before - chain.getBalance(t.signer.address)!;
      expect(chain.getBalance(route.tip.account)! - prior).toBe(route.tip.lamports);
      expect(balance(chain, t.a1) - balance(vm, t.a1)).toBe(checked.amountOut);
      expect(cost).toBe(route.selected.totalCostLamports);
      expect(route.selected.netOutputLamports).toBe(reference - cost);
      return { route, tx, cost };
    };
    // Mainnet tip accounts already exist. Seed the local recipients to cover rent.
    for (const key of JITO_TIP_ACCOUNTS) vm.airdrop(key, lamports(2000000n));
    const low = await bundled(25),
      high = await bundled(95);
    expect(low.cost).toBe(6200n);
    expect(high.cost).toBe(15000n);
    // Use captured mainnet prices with the local clock. No live bundles or wallet data.
    const market = JSON.parse(readFileSync(new URL("../../test/fixtures/transactions/mainnet-smart-routing.json", import.meta.url), "utf8"));
    const captured = market.tipFloor.lamports;
    const sampleFloor = {
      timestampMs: Date.now(),
      lamports: { 25: BigInt(captured[25]), 50: BigInt(captured[50]), 75: BigInt(captured[75]), 95: BigInt(captured[95]), 99: BigInt(captured[99]) },
    };
    const window = market.sharedFeeWindow;
    const count = window.lastSlot - window.firstSlot + 1;
    expect(count * market.lockedSets.length).toBe(200);
    const local = Object.assign(
      { ...rpc },
      {
        getRecentPrioritizationFees: () => ({
          send: async () => Array.from({ length: count }, (_, i) => ({ slot: context.slot - BigInt(i), prioritizationFee: BigInt(window.microLamportsPerCU) })),
        }),
        getFeeForMessage: (encoded: string) => ({
          send: async () => {
            const msg = getCompiledTransactionMessageDecoder().decode(Buffer.from(encoded, "base64"));
            if (msg.version !== 0) throw new Error("Expected v0");
            const budget = msg.instructions.filter((i) => msg.staticAccounts[i.programAddressIndex] === "ComputeBudget111111111111111111111111111111");
            const limit = Buffer.from(budget.find((i) => i.data?.[0] === 2)!.data!).readUInt32LE(1);
            const price = budget.find((i) => i.data?.[0] === 3);
            const bid = price ? Buffer.from(price.data!).readBigUInt64LE(1) : 0n;
            return { context, value: 5000n + (BigInt(limit) * bid + 999999n) / 1000000n };
          },
        }),
      },
    ) as typeof rpc;
    const smart = async (minMicroLamportsPerCU: bigint, withPolicy: boolean) => {
      // Synthetic history isolates the percentile decision from the fee sample.
      const observations = Array.from({ length: 20 }, (_, i) => ({
        bundleId: i.toString(16).padStart(64, "0"),
        submittedAtMs: Date.now() - 5000,
        tip: { percentile: i < 10 ? (25 as const) : (50 as const), lamports: i < 10 ? sampleFloor.lamports[25] : sampleFloor.lamports[50], capped: false },
        outcome: i < 6 || (i >= 10 && i < 19) ? ("landed" as const) : ("failed" as const),
      }));
      const result = await planSmartSwap(local, t.signer, { kind: "split", venues: [venue] }, intent, {
        ...settings,
        cluster: "mainnet",
        mode: "compare",
        tipFloor: sampleFloor,
        minMicroLamportsPerCU,
        maxTotalCostLamports: 200000n,
        maxTransactionFeeLamports: 200000n,
        maxTipLamports: 5000n,
        maxPriorityFeeLamports: 195000n,
        ...(withPolicy ? { landing: { observations, minLandingBps: 8000 } } : {}),
      });
      const checked = await result.swap.preflight();
      const chain = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
      const signed = await signTransaction([t.signer.keyPair], checked.transaction);
      expect(outcome(chain.sendTransaction(signed))).toBe("ok");
      const paid = before - chain.getBalance(t.signer.address)!;
      expect(balance(chain, t.a1) - balance(vm, t.a1)).toBe(reference);
      expect(paid).toBe(result.swap.selected.totalCostLamports);
      expect(result.swap.quotes).toHaveLength(2);
      return { channel: result.channel, paid: Number(paid), alternative: Number(result.swap.quotes[1]!.totalCostLamports) };
    };
    const normal = await smart(0n, false);
    const busy = await smart(1000000n, true);
    expect(normal).toEqual({ channel: "rpc", paid: 5000, alternative: 6000 });
    expect(busy.channel).toBe("jito");
    expect(busy.paid).toBe(6024);
    expect(busy.alternative).toBeGreaterThan(busy.paid);
    console.log("Smart replay", JSON.stringify({ output: Number(reference), normal, syntheticCongestion: busy }));
    // A controlled change in public slot minima, using exactly the same VM state for both planners.
    const tracker = new JitoLandingTracker(intent);
    const replay = async (adaptive: boolean, cheapSlots: number, skip?: number) => {
      const rpc = Object.assign(
        { ...local },
        {
          getRecentPrioritizationFees: () => ({
            send: async () =>
              Array.from({ length: count }, (_, i) => ({ slot: context.slot - BigInt(i), prioritizationFee: i < cheapSlots ? 0n : 1000000n })).filter(
                (_, i) => i !== skip,
              ),
          }),
        },
      );
      const options = {
        ...settings,
        cluster: "mainnet" as const,
        mode: "compare" as const,
        tipFloor: sampleFloor,
        maxTotalCostLamports: 200000n,
        maxTransactionFeeLamports: 200000n,
        maxPriorityFeeLamports: 195000n,
        maxTipLamports: 5000n,
      };
      const liquidity = { kind: "split" as const, venues: [venue] };
      const result = adaptive
        ? await planAdaptiveSwap(rpc, t.signer, liquidity, intent, { ...options, tracker, targetLandingBps: 8000 })
        : await planSmartSwap(rpc, t.signer, liquidity, intent, options);
      const checked = await result.swap.preflight();
      const copy = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
      expect(outcome(copy.sendTransaction(await signTransaction([t.signer.keyPair], checked.transaction)))).toBe("ok");
      const paid = before - copy.getBalance(t.signer.address)!;
      expect(paid).toBe(result.swap.selected.totalCostLamports);
      expect(balance(copy, t.a1) - balance(vm, t.a1)).toBe(reference);
      return { channel: result.channel, paid: Number(paid) };
    };
    const prior = await replay(false, 3),
      cooled = await replay(true, 3);
    const transient = await replay(true, 2),
      gap = await replay(true, 4, 1);
    expect(prior).toEqual({ channel: "jito", paid: 6000 });
    expect(cooled).toEqual({ channel: "rpc", paid: 5000 });
    expect(transient).toEqual(prior);
    expect(gap).toEqual(prior);
    expect(tracker.report().accepted).toBe(0);
    console.log("Adaptive replay", JSON.stringify({ output: Number(reference), prior, cooled, transient, gap }));
    const vault = acct(vm, p.vault1);
    function changeReserve(amount: bigint, target = vm) {
      const data = Buffer.from(vault.data);
      data.writeBigUInt64LE(amount, 64);
      target.setAccount({
        ...vault,
        executable: false,
        address: p.vault1,
        data: new Uint8Array(data),
        lamports: lamports(vault.lamports),
        space: BigInt(data.length),
      });
    }
    // Drop the first packet. On one fork liquidity holds, on the other it moves
    // while we wait. Only local LiteSVM sees the signed message.
    async function retryReplay(move: boolean) {
      const chain = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
      const local = svmConnection(chain, { includeTokenBalances: true }).rpc;
      const wires: string[] = [];
      const client = Object.assign(
        { ...rpc },
        {
          simulateTransaction: (...args: Parameters<typeof simulate>) => ({
            send: async () => ({ ...(await local.simulateTransaction(...args).send()), context }),
          }),
          getSignatureStatuses: (ids: Parameters<typeof local.getSignatureStatuses>[0]) => ({
            send: async () => ({ ...(await local.getSignatureStatuses(ids).send()), context }),
          }),
          sendTransaction: (...args: Parameters<typeof local.sendTransaction>) => ({
            send: async () => {
              wires.push(args[0]);
              if (wires.length === 1) {
                if (move) changeReserve(990_000_000n, chain);
                throw new DOMException("Lost packet", "TimeoutError");
              }
              return local.sendTransaction(...args).send();
            },
          }),
        },
      );
      const route = await planProtectedSwap(client, t.signer, { kind: "split", venues: [venue] }, intent, settings);
      const approved = await signTransaction([t.signer.keyPair], (await route.preflight()).transaction);
      const result = await submitSwapWithRetry(route, approved, { delayMs: 200 });
      expect(new Set(wires).size).toBe(1);
      expect(wires.length).toBe(result.attempts);
      const paid = before - chain.getBalance(t.signer.address)!;
      const output = balance(chain, t.a1) - balance(vm, t.a1);
      if (move) {
        expect(result).toMatchObject({ status: "unknown", attempts: 1, reason: "preflight" });
        expect(balance(chain, t.a0)).toBe(balance(vm, t.a0));
        expect(output).toBe(0n);
        expect(paid).toBe(0n);
      } else {
        expect(result).toMatchObject({ status: "confirmed", attempts: 2 });
        expect(balance(vm, t.a0) - balance(chain, t.a0)).toBe(intent.amountIn);
        expect(output).toBe(reference);
        expect(paid).toBe(checked.transactionFeeLamports);
      }
      return { sends: result.attempts, status: result.status, paid: Number(paid), output: Number(output) };
    }
    const recovered = await retryReplay(false);
    const guarded = await retryReplay(true);
    // The quote history allows 12 bps. A fixed 5 bps floor would reject this smaller move.
    const tight = await planProtectedSwap(rpc, t.signer, { kind: "split", venues: [venue] }, intent, { ...settings, maxSlippageBps: 5 });
    changeReserve(999_200_000n);
    const smallMove = await protectedPlan.preflight();
    expect(smallMove.amountOut).toBeLessThan(tight.protection.minimumAmountOut);
    await expect(tight.preflight()).rejects.toThrow(/Preflight simulation failed/);
    const moved = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
    expect(outcome(moved.sendTransaction(signed))).toBe("ok");
    expect(balance(moved, t.a1) - balance(vm, t.a1)).toBe(smallMove.amountOut);
    // A controlled 1% change exceeds both budgets.
    changeReserve(990_000_000n);
    await expect(low.route.preflight()).rejects.toThrow(/simulation failed/);
    const failedBundle = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
    const tipBefore = failedBundle.getBalance(low.route.tip.account);
    expect(outcome(failedBundle.sendTransaction(low.tx))).not.toBe("ok");
    expect(failedBundle.getBalance(low.route.tip.account)).toBe(tipBefore);
    console.log(
      "Jito replay",
      JSON.stringify({
        amountOut: Number(reference),
        ordinaryFee: Number(checked.transactionFeeLamports),
        lowerTipCost: Number(low.cost),
        higherTipCost: Number(high.cost),
        failedTip: 0,
      }),
    );
    const stale = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
    const loose = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
    await expect(protectedPlan.preflight()).rejects.toThrow(/Preflight simulation failed/);
    expect(vm.getBalance(t.signer.address)).toBe(before);
    expect(outcome(stale.sendTransaction(signed))).not.toBe("ok");
    const failedFee = before - stale.getBalance(t.signer.address)!;
    expect(failedFee).toBe(5000n);
    console.log("Retry replay", JSON.stringify({ recovered, guarded, staleExecutionFee: Number(failedFee) }));
    expect(balance(stale, t.a0)).toBe(balance(vm, t.a0));
    expect(outcome(await send(loose, t.signer, [...base.plan.instructions]))).toBe("ok");
    const staleCredit = balance(loose, t.a1) - balance(vm, t.a1);
    expect(staleCredit).toBeLessThan(protectedPlan.protection.minimumAmountOut);
    console.log(
      "Protected replay",
      JSON.stringify({
        reference: Number(reference),
        smallMove: Number(smallMove.amountOut),
        tightMinimum: Number(tight.protection.minimumAmountOut),
        staleCredit: Number(staleCredit),
        toleranceBps: protectedPlan.protection.toleranceBps,
        minimum: Number(protectedPlan.protection.minimumAmountOut),
        unprotectedMinimum: Number(intent.minimumAmountOut),
        verifiedFee: Number(checked.transactionFeeLamports),
        failedFee: Number(failedFee),
        preflightFee: Number(before - vm.getBalance(t.signer.address)!),
        markerBytes: protectedPlan.plan.wireBytes - base.plan.wireBytes,
      }),
    );
  });

  it.each([37, 1200])("compares a direct swap against a Token-2022 bridge charging %i bps twice", async (bps) => {
    const admin = await funded();
    const signers = [await generateKeyPairSigner(), await generateKeyPairSigner(), await generateKeyPairSigner(), await generateKeyPairSigner()].sort((a, b) =>
      Buffer.compare(key(a.address), key(b.address)),
    );
    const a = await mint(admin, TOKEN, 6, undefined, signers[0]!);
    const bridge = await mint(admin, TOKEN_2022, 6, { bps, max: 10000000n }, signers[1]!);
    const extra = await mint(admin, TOKEN, 6, undefined, signers[2]!);
    const z = await mint(admin, TOKEN, 6, undefined, signers[3]!);
    const direct = await pool({ pair: { admin, m0: a, m1: z }, reserve1: 1000000000n });
    const first = await pool({ pair: { admin, m0: a, m1: bridge, config: direct.config }, reserve1: 1100000000n });
    const last = await pool({ pair: { admin, m0: bridge, m1: z, config: first.config }, reserve1: 1000000000n });
    const middle = await pool({ pair: { admin, m0: bridge, m1: extra, config: last.config }, reserve1: 1000000000n });
    const exitPool = await pool({ pair: { admin, m0: extra, m1: z, config: middle.config }, reserve1: 1000000000n });
    const t = await trader(direct);
    const mid = await account(admin, bridge, t.signer.address, 0n);
    const mid2 = await account(admin, extra, t.signer.address, 0n);
    const vm = LiteSVM.fromBytes(d.svm.toBytes()).withSigverify(true);
    const { rpc } = svmConnection(vm, { includeTokenBalances: true });
    const context = { slot: 100n };
    const latest = rpc.getLatestBlockhash,
      simulate = rpc.simulateTransaction;
    Object.assign(rpc, {
      getLatestBlockhash: () => ({ send: async () => ({ ...(await latest().send()), context }) }),
      simulateTransaction: (...args: Parameters<typeof simulate>) => ({ send: async () => ({ ...(await simulate(...args).send()), context }) }),
      getRecentPrioritizationFees: () => ({ send: async () => Array.from({ length: 40 }, (_, i) => ({ slot: 100n - BigInt(i), prioritizationFee: 0n })) }),
      getFeeForMessage: () => ({ send: async () => ({ context, value: 5000n }) }),
    });
    // Exercise the production account decoders against real local program layouts.
    const snapshot = {
      getGenesisHash: () => ({ send: async () => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" }),
      getMultipleAccounts: (ids: Address[]) => ({
        send: async () => ({
          context,
          value: ids.map((id) => {
            const ac = acct(vm, id),
              data = Buffer.from(ac.data);
            if (id === "SysvarC1ock11111111111111111111111111111111") data.writeBigUInt64LE(context.slot, 0);
            return { owner: ac.programAddress, executable: false, data: [data.toString("base64"), "base64"] };
          }),
        }),
      }),
    } as unknown as Parameters<typeof discoverLiquidity>[0];
    const markets = await Promise.all(
      [direct, first, last, middle, exitPool].map(async (p) => {
        const r = await discoverLiquidity(snapshot, { inputMint: p.m0.address, outputMint: p.m1.address }, { token2022: true, pools: [p.pool] });
        expect(r.rejected).toEqual([]);
        return r.pools[0]!;
      }),
    );
    const intent = {
      owner: t.signer.address,
      source: t.a0,
      destination: t.a1,
      inputMint: a.address,
      outputMint: z.address,
      amountIn: 1000000n,
      minimumAmountOut: 700000n,
      outputValue: { lamports: 1n, units: 1n },
    };
    const result = await planMultiHopSwap(rpc, t.signer, markets.slice(0, 3), intent, {
      intermediates: [{ mint: bridge.address, account: mid }],
      maxPriorityFeeLamports: 0n,
    });
    expect(result.rejected).toEqual([]);
    expect(result.quotes).toHaveLength(2);
    const single = result.quotes.find((q) => q.hops.length === 1)!;
    const via = result.quotes.find((q) => q.hops.length === 2)!;
    expect(via.amountOut).toBe(via.hops[1]!.estimatedAmountOut);
    expect(result.selected.hops.length).toBe(bps === 37 ? 2 : 1);
    const balance = (id: Address) => Buffer.from(acct(vm, id).data).readBigUInt64LE(64);
    const three = await planMultiHopSwap(rpc, t.signer, [markets[1]!, markets[3]!, markets[4]!], intent, {
      intermediates: [
        { mint: bridge.address, account: mid },
        { mint: extra.address, account: mid2 },
      ],
      maxHops: 3,
      maxPriorityFeeLamports: 0n,
    });
    expect(three.selected.hops).toHaveLength(3);
    const copy = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
    expect(outcome(await send(copy, t.signer, [...three.plan.instructions]))).toBe("ok");
    for (const id of [mid, mid2]) expect(Buffer.from(acct(copy, id).data).readBigUInt64LE(64)).toBe(0n);
    expect(Buffer.from(acct(copy, t.a1).data).readBigUInt64LE(64) - balance(t.a1)).toBe(three.selected.amountOut);
    const start = balance(t.a0),
      end = balance(t.a1),
      payer = vm.getBalance(t.signer.address)!;
    expect(outcome(await send(vm, t.signer, [...result.plan.instructions]))).toBe("ok");
    expect(start - balance(t.a0)).toBe(intent.amountIn);
    expect(balance(mid)).toBe(0n);
    const fee = payer - vm.getBalance(t.signer.address)!;
    expect(balance(t.a1) - end - fee).toBe(result.selected.netOutputLamports);
    console.log(
      "Bridge replay",
      JSON.stringify({
        bps,
        fee: Number(fee),
        direct: Number(single.netOutputLamports),
        bridge: Number(via.netOutputLamports),
        hops: result.selected.hops.length,
        net: Number(result.selected.netOutputLamports),
      }),
    );
  });

  it.each([false, true])("routes equal-output swaps across two pools with synthetic fee history (transfer fees %s)", async (transferFees) => {
    const first = await pool(transferFees ? { fee0: { bps: 37, max: 10n ** 12n }, fee1: { bps: 37, max: 10n ** 12n } } : {});
    const second = await pool({ pair: first });
    const t = await trader(first);
    const payer = t.signer.address;
    const state = d.svm.toBytes();
    const vm = () => LiteSVM.fromBytes(state).withSigverify(true);
    const chain = vm();
    const { rpc } = svmConnection(chain, { includeTokenBalances: true });
    const latest = rpc.getLatestBlockhash,
      simulate = rpc.simulateTransaction;
    const context = { slot: 100n };
    // Only fee observations are synthetic. The second pool recently cooled down.
    // LiteSVM omits the fee field. Check the message quote against each signed payer debit below.
    Object.assign(rpc, {
      getLatestBlockhash: () => ({ send: async () => ({ ...(await latest().send()), context }) }),
      simulateTransaction: (...args: Parameters<typeof simulate>) => ({ send: async () => ({ ...(await simulate(...args).send()), context }) }),
      getRecentPrioritizationFees: (keys: Address[]) => ({
        send: async () => {
          const cooled = keys.includes(second.pool);
          expect(keys).toEqual(expect.arrayContaining([payer, t.a0, t.a1, cooled ? second.vault0 : first.vault0]));
          return Array.from({ length: 40 }, (_, i) => ({ slot: 100n - BigInt(i), prioritizationFee: cooled && i < 10 ? 2000n : 141935n }));
        },
      }),
      getFeeForMessage: (encoded: string) => ({
        send: async () => {
          const msg = getCompiledTransactionMessageDecoder().decode(Buffer.from(encoded, "base64"));
          if (msg.version !== 0) throw new Error("Expected v0");
          const budget = msg.instructions.filter((ix) => msg.staticAccounts[ix.programAddressIndex] === "ComputeBudget111111111111111111111111111111");
          const limit = Buffer.from(budget.find((ix) => ix.data?.[0] === 2)!.data!).readUInt32LE(1);
          const bid = Buffer.from(budget.find((ix) => ix.data?.[0] === 3)!.data!).readBigUInt64LE(1);
          return { context, value: 5000n * BigInt(msg.header.numSignerAccounts) + (BigInt(limit) * bid + 999999n) / 1000000n };
        },
      }),
    });
    const routes = [first, second].map((p, i) => ({
      id: i ? "cooled" : "busy",
      additionalCostLamports: 0n,
      instructions: [swap("swap_base_input", p, t, true, 1_000_000n, 3_800_000_000n)],
    }));
    const options = { maxPriorityFeeLamports: 5000n, maxTransactionFeeLamports: 10000n };
    const routed = await planTransactionRoute(rpc, t.signer, routes, options);
    const checked = await planSwapRoute(
      rpc,
      t.signer,
      routes,
      {
        owner: payer,
        source: t.a0,
        destination: t.a1,
        inputMint: first.m0.address,
        outputMint: first.m1.address,
        amountIn: 1_000_000n,
        minimumAmountOut: 3_800_000_000n,
        outputValue: { lamports: 1n, units: 1n },
      },
      options,
    );
    expect(checked.selected.id).toBe(routed.selected.id);
    expect(routed.selected.id).toBe("cooled");
    expect(routed.quotes).toHaveLength(2);
    const baseline = await optimizeTransaction(rpc, t.signer, routes[0]!.instructions, { dynamicPriorityFee: {}, maxPriorityFeeLamports: 5000n });
    const prior = await optimizeTransaction(rpc, t.signer, routes[1]!.instructions, { dynamicPriorityFee: {}, maxPriorityFeeLamports: 5000n });
    const run = async (instructions: readonly Instruction[]) => {
      const local = vm();
      const start = local.getBalance(payer)!;
      const amount = (key: Address) => Buffer.from(acct(local, key).data).readBigUInt64LE(64);
      const input = amount(t.a0),
        output = amount(t.a1);
      expect(outcome(await send(local, t.signer, [...instructions]))).toBe("ok");
      return { fee: start - local.getBalance(payer)!, input: input - amount(t.a0), output: amount(t.a1) - output };
    };
    const a = await run(baseline.instructions),
      b = await run(prior.instructions),
      best = await run(routed.plan.instructions);
    expect(best.input).toBe(1_000_000n);
    expect(checked.selected.amountOut).toBe(best.output);
    expect(best.output).toBeGreaterThanOrEqual(3_800_000_000n);
    expect([a.input, a.output]).toEqual([best.input, best.output]);
    expect([b.input, b.output]).toEqual([best.input, best.output]);
    expect(routed.selected.transactionFeeLamports).toBe(best.fee);
    expect(routed.quotes[1]!.transactionFeeLamports).toBe(a.fee);
    expect(best.fee).toBeLessThan(a.fee);
    expect(best.fee).toBeLessThan(b.fee);
    console.log(
      "CP-Swap route",
      JSON.stringify({
        transferFees,
        firstFee: Number(a.fee),
        samePoolLongWindowFee: Number(b.fee),
        routedFee: Number(best.fee),
        input: String(best.input),
        output: String(best.output),
        bid: String(routed.selected.microLamportsPerCU),
        priority: Number(routed.selected.priorityFeeLamports),
      }),
    );
  });

  it("packs four pools into fewer signed v0 transactions with a warmed lookup table", async () => {
    const payer = await funded();
    const groups: Instruction[][] = [];
    const watched: Address[] = [];
    const traderKeys = new Set<Address>();
    for (let i = 0; i < 4; i++) {
      const p = await pool(i % 2 ? { fee1: { bps: 37, max: 10n ** 12n } } : {});
      const t = await trader(p, undefined, undefined, payer);
      traderKeys.add(t.a0).add(t.a1).add(t.lp);
      groups.push([swap("swap_base_input", p, t, true, 1_000_000n, 1n)]);
      watched.push(...watchAll(p, t));
    }
    const vm = LiteSVM.fromBytes(d.svm.toBytes()).withSigverify(true);
    // Reusable pool accounts only. User token accounts and the payer stay outside the table.
    const keys = [...new Set(groups.flat().flatMap((ix) => ix.accounts!.map((a) => a.address)))].filter((k) => k !== payer.address);
    const start = vm.getBalance(payer.address)!;
    const reusableAddresses = keys.filter((k) => !traderKeys.has(k));
    const managedVM = LiteSVM.fromBytes(vm.toBytes()).withSigverify(true);
    const table = await createTestTable(vm, payer, reusableAddresses);
    const rent = vm.getBalance(table)!;
    const setupFee = start - vm.getBalance(payer.address)! - rent;
    vm.warpToSlot(vm.getClock().slot + 1n);
    const state = vm.toBytes();
    const setup = await planLookupTable(svmConnection(managedVM).rpc, payer, groups, { reusableAddresses, maxRentLamports: rent });
    expect(setup.action).toBe("create");
    expect(setup.setupTransactions).toHaveLength(1);
    for (const transaction of setup.setupTransactions) expect(outcome(await send(managedVM, payer, transaction))).toBe("ok");
    const managedRent = managedVM.getBalance(setup.table!)!;
    const managedSetupFee = start - managedVM.getBalance(payer.address)! - managedRent;
    expect(managedSetupFee).toBeLessThan(setupFee);
    expect(managedRent).toBe(setup.rentLamports);
    expect(managedRent).toBeLessThan(rent);
    managedVM.warpToSlot(managedVM.getClock().slot + 1n);
    const managedState = managedVM.toBytes();
    const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/transactions/mainnet-cp-swap-fees.json", import.meta.url), "utf8")) as {
      landed: { microLamportsPerCU: string | null }[];
    };
    const high = fixture.landed.reduce((n, t) => (BigInt(t.microLamportsPerCU ?? 0) > n ? BigInt(t.microLamportsPerCU!) : n), 0n);
    for (const microLamportsPerCU of new Set([0n, high])) {
      const run = async (mode: "single" | "smart" | "lookup" | "managed") => {
        const chain = LiteSVM.fromBytes(mode === "managed" ? managedState : state).withSigverify(true);
        const { rpc } = svmConnection(chain);
        const before = chain.getBalance(payer.address)!;
        const logs: string[] = [];
        const sizes: number[] = [];
        let index = 0;
        while (index < groups.length) {
          const plan = await planNextBatch(rpc, payer, groups.slice(index), {
            microLamportsPerCU,
            maxGroups: mode === "single" ? 1 : 64,
            lookupTables: mode === "managed" ? setup.lookupTables : mode === "lookup" ? [table] : undefined,
          });
          expect(plan.wireBytes).toBeLessThanOrEqual(1232);
          expect(plan.groupCount).toBeGreaterThan(0);
          expect(plan.remainingGroups).toBe(groups.length - index - plan.groupCount);
          if (mode === "lookup") {
            expect(plan.lookup!.bytesSaved).toBeGreaterThan(0);
            expect(plan.wireBytes + plan.lookup!.bytesSaved).toBeGreaterThan(1232);
          }
          const actual = await send(chain, payer, [...plan.instructions]);
          expect(outcome(actual)).toBe("ok");
          expect(meta(actual).computeUnitsConsumed()).toBe(BigInt(plan.unitsConsumed));
          logs.push(...events(actual));
          sizes.push(plan.wireBytes);
          index += plan.groupCount;
        }
        return { logs, accounts: watched.map((k) => bytes(chain, k)), sizes, fee: Number(before - chain.getBalance(payer.address)!) };
      };
      const single = await run("single"),
        smart = await run("smart"),
        lookup = await run("lookup"),
        managed = await run("managed");
      expect(managed.sizes).toHaveLength(1);
      expect(managed.fee).toBe(lookup.fee);
      expect(managed.sizes[0]!).toBeLessThanOrEqual(setup.projectedBytes!);
      expect(single.sizes).toHaveLength(4);
      expect(lookup.sizes).toHaveLength(1);
      expect(smart.sizes.length).toBeGreaterThan(1);
      expect(smart.fee).toBeLessThan(single.fee);
      expect(lookup.fee).toBeLessThan(smart.fee);
      for (const candidate of [smart, lookup, managed]) {
        expect(candidate.logs).toEqual(single.logs);
        expect(candidate.accounts).toEqual(single.accounts);
      }
      console.log(
        "CP-Swap managed",
        JSON.stringify({
          price: String(microLamportsPerCU),
          fullKeys: reusableAddresses.length,
          added: setup.addedAddresses.length,
          setupFee: Number(managedSetupFee),
          rent: Number(managedRent),
          fee: managed.fee,
          bytes: managed.sizes[0],
        }),
      );
      console.log(
        "CP-Swap lookup",
        JSON.stringify({
          price: String(microLamportsPerCU),
          setupFee: Number(setupFee),
          rent: Number(rent),
          single: single.fee,
          smart: smart.fee,
          lookup: lookup.fee,
          sizes: [single.sizes, smart.sizes, lookup.sizes],
        }),
      );
    }
  });

  it.each([
    { implementation: "TypeHelm", transferFees: false },
    { implementation: "TypeHelm", transferFees: true },
    { implementation: "Raydium", transferFees: false },
    { implementation: "Raydium", transferFees: true },
  ])(
    "replays mainnet prices for separate and atomic CP-Swap calls ($implementation, transfer fees $transferFees)",
    async ({ implementation, transferFees }) => {
      const capture: {
        genesis: string;
        program: string;
        slotMinimums: [number, string][];
        contextSlot: number;
        landed: { version: number | string; microLamportsPerCU: string | null }[];
      } = JSON.parse(readFileSync(new URL("../../test/fixtures/transactions/mainnet-cp-swap-fees.json", import.meta.url), "utf8"));
      expect(capture.genesis).toBe("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
      expect(capture.program).toBe(PROGRAM);
      const floors = capture.slotMinimums.map(([slot, fee]) => ({ slot: BigInt(slot), prioritizationFee: BigInt(fee) }));
      const median = estimatePriorityFee(floors, BigInt(capture.contextSlot));
      // The public pool supplies the prices only. Both executions use the same local fixture state.
      const prices = new Set([median.microLamportsPerCU]);
      for (const tx of capture.landed) if (tx.version === 0 && tx.microLamportsPerCU !== null) prices.add(BigInt(tx.microLamportsPerCU));
      const p = await pool(transferFees ? { fee0: { bps: 150, max: 1_000_000n }, fee1: { bps: 37, max: 10n ** 12n } } : {});
      const t = await trader(p);
      const payer = t.signer.address;
      const state = (implementation === "TypeHelm" ? d.svm : original).toBytes();
      const makeVM = () => LiteSVM.fromBytes(state).withSigverify(true);
      const buy = swap("swap_base_input", p, t, true, 1_000_000n, 1n);
      const sell = swap("swap_base_output", p, t, false, 9_000_000_000n, 500_000n);
      const deposit = liquidity("deposit", p, t, 1_000_000n, 10n ** 12n, 10n ** 15n);
      const withdraw = liquidity("withdraw", p, t, 500_000n, 0n, 0n);
      const flows = { "swap + deposit": [buy, deposit], "deposit + withdraw": [deposit, withdraw], "two swaps": [buy, sell] };
      for (const [flow, steps] of Object.entries(flows)) {
        for (const microLamportsPerCU of prices) {
          const options = { microLamportsPerCU };
          const separate = makeVM();
          const atomic = makeVM();
          const start = atomic.getBalance(payer)!;
          const expectedEvents: string[] = [];
          let separatePriority = 0n;
          // Price the second transaction after the first has landed. A withdrawal needs the LP tokens minted by the deposit.
          for (const step of steps) {
            const plan = await optimizeTransaction(svmConnection(separate).rpc, t.signer, [step], options);
            expect(plan.microLamportsPerCU).toBe(microLamportsPerCU);
            const result = await send(separate, t.signer, [...plan.instructions]);
            expect(outcome(result)).toBe("ok");
            expectedEvents.push(...events(result));
            separatePriority += plan.priorityFeeLamports;
          }
          const batch = await optimizeBatch(
            svmConnection(atomic).rpc,
            t.signer,
            steps.map((step) => [step]),
            options,
          );
          expect(batch).toMatchObject({ microLamportsPerCU, separateSignatureCount: 2, signatureCount: 1, groupOffsets: [0, 1] });
          expect(atomic.getBalance(payer)).toBe(start);
          const actual = await send(atomic, t.signer, [...batch.instructions]);
          expect(outcome(actual)).toBe("ok");
          expect(meta(actual).computeUnitsConsumed()).toBe(BigInt(batch.unitsConsumed));
          expect(events(actual)).toEqual(expectedEvents);
          for (const key of watchAll(p, t)) expect(bytes(atomic, key)).toBe(bytes(separate, key));
          const splitFee = start - separate.getBalance(payer)!;
          const batchFee = start - atomic.getBalance(payer)!;
          expect(splitFee - batchFee).toBe(5000n + separatePriority - batch.priorityFeeLamports);
          expect(batchFee).toBeLessThan(splitFee);
          console.log(
            "CP-Swap batch",
            JSON.stringify({
              implementation,
              transferFees,
              flow,
              price: String(microLamportsPerCU),
              splitFee: Number(splitFee),
              batchFee: Number(batchFee),
              bytes: batch.wireBytes,
              units: batch.unitsConsumed,
            }),
          );
        }
      }
      const vm = makeVM();
      const before = watchAll(p, t).map((key) => bytes(vm, key));
      const impossible = liquidity("withdraw", p, t, 500_000n, 10n ** 15n, 0n);
      await expect(optimizeBatch(svmConnection(vm).rpc, t.signer, [[deposit], [impossible]])).rejects.toThrow(/Probe simulation failed/);
      expect(watchAll(p, t).map((key) => bytes(vm, key))).toEqual(before);
    },
  );

  // Only the slot and fee history are synthetic. LiteSVM executes the signed transactions
  // from the same pool state, including token transfers and the pool's own fee calculations.
  it.each([false, true])("plans swaps and liquidity changes without changing balances or events (transfer fees %s)", async (transferFees) => {
    const p = await pool(transferFees ? { fee0: { bps: 150, max: 1_000_000n }, fee1: { bps: 37, max: 10n ** 12n } } : {});
    const t = await trader(p);
    const payer = t.signer.address;
    const vm = LiteSVM.fromBytes(d.svm.toBytes()).withSigverify(true);
    const { rpc } = svmConnection(vm);
    const latest = rpc.getLatestBlockhash;
    const policy = { dynamicPriorityFee: { percentile: 50 }, maxPriorityFeeLamports: 2000n };
    const sampleBids = [0n, 500n, 2_000n, 5_000n, 200_000n];
    Object.assign(rpc, {
      getLatestBlockhash: () => ({
        send: async () => ({ ...(await latest().send()), context: { slot: 100n } }),
      }),
      getRecentPrioritizationFees: (keys: Address[]) => ({
        send: async () => {
          expect(keys).toEqual(expect.arrayContaining([payer, p.pool, p.vault0, p.vault1, t.a0, t.a1]));
          expect(keys).not.toContain(p.authority);
          return sampleBids.map((prioritizationFee, i) => ({ slot: 100n - BigInt(i), prioritizationFee }));
        },
      }),
    });
    const run = async (label: string, instructions: Instruction[]) => {
      const state = vm.toBytes();
      const baseline = LiteSVM.fromBytes(state).withSigverify(true);
      const fixedBid = LiteSVM.fromBytes(state).withSigverify(true);
      const start = vm.getBalance(payer)!;
      const fixed = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageComputeUnitLimit(200_000, m),
        (m) => setTransactionMessageComputeUnitPrice(10_000n, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
      ).instructions;
      const budgetOnly = await optimizeTransaction(svmConnection(fixedBid).rpc, t.signer, fixed);
      const plan = await optimizeTransaction(rpc, t.signer, fixed, policy);
      expect(plan.originalPriorityFeeLamports).toBe(2000n);
      expect(budgetOnly.microLamportsPerCU).toBe(10_000n);
      expect(plan.microLamportsPerCU).toBe(2_000n);
      expect(plan.unitLimit).toBe(budgetOnly.unitLimit);
      expect(vm.getBalance(payer)).toBe(start);
      const fixedResult = await send(baseline, t.signer, [...fixed]);
      const budgetResult = await send(fixedBid, t.signer, [...budgetOnly.instructions]);
      const optimized = await send(vm, t.signer, [...plan.instructions]);
      expect(outcome(fixedResult)).toBe("ok");
      expect(outcome(budgetResult)).toBe("ok");
      expect(outcome(optimized)).toBe("ok");
      expect(events(optimized)).toEqual(events(fixedResult));
      expect(events(optimized)).toEqual(events(budgetResult));
      for (const key of watchAll(p, t)) {
        expect(bytes(vm, key)).toBe(bytes(baseline, key));
        expect(bytes(vm, key)).toBe(bytes(fixedBid, key));
      }
      expect(meta(optimized).computeUnitsConsumed()).toBe(BigInt(plan.unitsConsumed));
      const before = start - baseline.getBalance(payer)!;
      const manual = start - fixedBid.getBalance(payer)!;
      const after = start - vm.getBalance(payer)!;
      expect(before - after).toBe(2000n - plan.priorityFeeLamports);
      expect(manual - after).toBe(budgetOnly.priorityFeeLamports - plan.priorityFeeLamports);
      expect(after).toBeLessThan(manual);
      expect(manual).toBeLessThan(before);
      console.log(
        "CP-Swap network fees",
        JSON.stringify({
          transferFees,
          label,
          units: plan.unitsConsumed,
          limit: plan.unitLimit,
          before: Number(before),
          manual: Number(manual),
          after: Number(after),
        }),
      );
    };
    await run("exact input", [swap("swap_base_input", p, t, true, 1_000_000n, 1n)]);
    await run("exact output", [swap("swap_base_output", p, t, false, 9_000_000_000n, 500_000n)]);
    const deposit = liquidity("deposit", p, t, 1_000_000n, 10n ** 12n, 10n ** 15n);
    const withdraw = liquidity("withdraw", p, t, 500_000n, 0n, 0n);
    await run("deposit", [deposit]);
    await run("withdraw", [withdraw]);
    await run("swap and deposit", [swap("swap_base_input", p, t, true, 1_000_000n, 1n), deposit]);
    const before = watchAll(p, t).map((key) => bytes(vm, key));
    const invalid = swap("swap_base_input", p, t, true, 1_000_000n, 10n ** 15n);
    await expect(optimizeTransaction(rpc, t.signer, [invalid], policy)).rejects.toThrow(/Probe simulation failed/);
    expect(watchAll(p, t).map((key) => bytes(vm, key))).toEqual(before);
  });

  it("swaps both ways, by input and by output, as the original (SPL Token pool)", async () => {
    const p = await pool();
    const t = await trader(p);
    expect(await both("swap_base_input 0→1", t.signer, [swap("swap_base_input", p, t, true, 1_000_000n, 1n)], watchAll(p, t))).toBe("ok");
    expect(await both("swap_base_input 1→0", t.signer, [swap("swap_base_input", p, t, false, 7_000_000_000n, 1n)], watchAll(p, t))).toBe("ok");
    // The clock moves on: the observation ring records a new point.
    for (const vm of vms()) {
      const c = vm.getClock();
      c.unixTimestamp += 20n;
      vm.setClock(c);
    }
    expect(await both("swap_base_output 0→1", t.signer, [swap("swap_base_output", p, t, true, 10_000_000n, 3_000_000_000n)], watchAll(p, t))).toBe("ok");
    expect(await both("swap_base_output 1→0", t.signer, [swap("swap_base_output", p, t, false, 9_000_000_000n, 500_000n)], watchAll(p, t))).toBe("ok");
    // Slippage and zero amounts.
    expect(await both("slippage (input)", t.signer, [swap("swap_base_input", p, t, true, 1_000_000n, 10n ** 15n)], watchAll(p, t))).toBe(custom(6005));
    expect(await both("slippage (output)", t.signer, [swap("swap_base_output", p, t, true, 1n, 3_000_000_000n)], watchAll(p, t))).toBe(custom(6005));
    expect(await both("zero in", t.signer, [swap("swap_base_input", p, t, true, 0n, 0n)], watchAll(p, t))).not.toBe("ok");
    expect(await both("zero out", t.signer, [swap("swap_base_output", p, t, true, 1_000n, 0n)], watchAll(p, t))).not.toBe("ok");
  });

  it("deposits and withdraws liquidity as the original", async () => {
    const p = await pool();
    const t = await trader(p);
    expect(await both("deposit", t.signer, [liquidity("deposit", p, t, 1_000_000n, 10n ** 12n, 10n ** 15n)], watchAll(p, t))).toBe("ok");
    expect(await both("withdraw half", t.signer, [liquidity("withdraw", p, t, 500_000n, 0n, 0n)], watchAll(p, t))).toBe("ok");
    expect(await both("deposit slippage", t.signer, [liquidity("deposit", p, t, 1_000_000n, 1n, 1n)], watchAll(p, t))).toBe(custom(6005));
    expect(await both("withdraw more than held", t.signer, [liquidity("withdraw", p, t, 10n ** 9n, 0n, 0n)], watchAll(p, t))).not.toBe("ok");
    expect(await both("withdraw slippage", t.signer, [liquidity("withdraw", p, t, 100_000n, 10n ** 15n, 0n)], watchAll(p, t))).toBe(custom(6005));
    expect(await both("deposit zero", t.signer, [liquidity("deposit", p, t, 0n, 1n, 1n)], watchAll(p, t))).not.toBe("ok");
  });

  it("collects protocol and fund fees for their owners only", async () => {
    const p = await pool();
    const t = await trader(p);
    for (let i = 0; i < 3; i++)
      await both(`fee swap ${i}`, t.signer, [swap("swap_base_input", p, t, i % 2 === 0, i % 2 === 0 ? 5_000_000n : 20_000_000_000n, 1n)], watchAll(p, t));
    const collect = (name: "collect_protocol_fee" | "collect_fund_fee", owner: KeyPairSigner, r0: Address, r1: Address) =>
      ix(name, { amount_0_requested: new BN("18446744073709551615"), amount_1_requested: new BN("18446744073709551615") }, [
        { address: owner.address, signer: owner },
        { address: p.authority },
        { address: p.pool, writable: true },
        { address: p.config },
        { address: p.vault0, writable: true },
        { address: p.vault1, writable: true },
        { address: p.m0.address },
        { address: p.m1.address },
        { address: r0, writable: true },
        { address: r1, writable: true },
        { address: TOKEN },
        { address: TOKEN_2022 },
      ]);
    const r0 = await account(p.admin, p.m0, p.protocolOwner.address, 0n);
    const r1 = await account(p.admin, p.m1, p.protocolOwner.address, 0n);
    const watch = [p.pool, p.vault0, p.vault1, r0, r1];
    expect(await both("protocol fee by a stranger", t.signer, [collect("collect_protocol_fee", t.signer, r0, r1)], watch)).toBe(custom(6001));
    expect(await both("protocol fee", p.protocolOwner, [collect("collect_protocol_fee", p.protocolOwner, r0, r1)], watch)).toBe("ok");
    expect(await both("fund fee by the protocol owner", p.protocolOwner, [collect("collect_fund_fee", p.protocolOwner, r0, r1)], watch)).toBe(custom(6001));
    expect(await both("fund fee", p.fundOwner, [collect("collect_fund_fee", p.fundOwner, r0, r1)], watch)).toBe("ok");
  });

  it("swaps and provides liquidity through Token-2022 transfer fees as the original", async () => {
    const p = await pool({ fee0: { bps: 150, max: 1_000_000n }, fee1: { bps: 37, max: 10n ** 12n } });
    const t = await trader(p);
    expect(await both("t22 swap_base_input 0→1", t.signer, [swap("swap_base_input", p, t, true, 3_000_000n, 1n)], watchAll(p, t))).toBe("ok");
    expect(await both("t22 swap_base_output 1→0", t.signer, [swap("swap_base_output", p, t, false, 50_000_000_000n, 777_777n)], watchAll(p, t))).toBe("ok");
    expect(await both("t22 deposit", t.signer, [liquidity("deposit", p, t, 2_000_000n, 10n ** 12n, 10n ** 15n)], watchAll(p, t))).toBe("ok");
    expect(await both("t22 withdraw", t.signer, [liquidity("withdraw", p, t, 1_000_000n, 0n, 0n)], watchAll(p, t))).toBe("ok");
  });

  it("refuses wrong accounts and disabled pools as the original", async () => {
    const p = await pool();
    const t = await trader(p);
    const other = await pool();
    const ot = await trader(other);
    // Another pool's vaults with this pool, another config, another observation account.
    const mixed = swap("swap_base_input", p, t, true, 1_000_000n, 1n);
    const withAccount = (i: number, a: Address) => ({
      ...mixed,
      accounts: mixed.accounts!.map((m, j) => (j === i ? { ...m, address: a } : m)) as Instruction["accounts"],
    });
    expect(await both("wrong config", t.signer, [withAccount(2, other.config)], watchAll(p, t))).toBe(custom(2012));
    expect(await both("wrong input vault", t.signer, [withAccount(6, other.vault0)], watchAll(p, t))).toBe(custom(2003));
    expect(await both("wrong observation", t.signer, [withAccount(12, other.observation)], watchAll(p, t))).toBe(custom(2012));
    expect(await both("wrong input mint", t.signer, [withAccount(10, p.m1.address)], watchAll(p, t))).toBe(custom(2012));
    expect(await both("same vault twice", t.signer, [withAccount(7, p.vault0)], watchAll(p, t))).not.toBe("ok");
    expect(await both("not the pool authority", t.signer, [withAccount(1, t.a0)], watchAll(p, t))).toBe(custom(2006));
    expect(
      await both(
        "another trader's account",
        t.signer,
        [{ ...mixed, accounts: mixed.accounts!.map((m, j) => (j === 4 ? { ...m, address: ot.a0 } : m)) as Instruction["accounts"] }],
        watchAll(p, t),
      ),
    ).not.toBe("ok");
    // Deposits into another pool's vaults; a wrong LP mint.
    const dep = liquidity("deposit", p, t, 1_000n, 10n ** 12n, 10n ** 15n);
    const depWith = (i: number, a: Address) => ({
      ...dep,
      accounts: dep.accounts!.map((m, j) => (j === i ? { ...m, address: a } : m)) as Instruction["accounts"],
    });
    expect(await both("deposit: wrong vault", t.signer, [depWith(6, other.vault0)], watchAll(p, t))).not.toBe("ok");
    expect(await both("deposit: wrong LP mint", t.signer, [depWith(12, other.lp)], watchAll(p, t))).toBe(custom(6004));
    expect(await both("deposit: wrong token program", t.signer, [depWith(8, TOKEN_2022)], watchAll(p, t))).not.toBe("ok");
    // A pool with swaps disabled (status bit 2), deposits disabled (bit 0).
    const off = await pool({ status: 5 });
    const ofT = await trader(off);
    expect(await both("swaps disabled", ofT.signer, [swap("swap_base_input", off, ofT, true, 1_000_000n, 1n)], watchAll(off, ofT))).toBe(custom(6000));
    expect(await both("deposits disabled", ofT.signer, [liquidity("deposit", off, ofT, 1_000n, 10n ** 12n, 10n ** 15n)], watchAll(off, ofT))).toBe(
      custom(6000),
    );
    // update_pool_status needs Raydium's admin.
    const status = ix("update_pool_status", { status: 0 }, [
      { address: t.signer.address, signer: t.signer },
      { address: off.pool, writable: true },
    ]);
    expect(await both("update_pool_status by a stranger", t.signer, [status], [off.pool])).toBe(custom(2012));
    // The configuration instructions need it too.
    const [newConfig] = await pda(PROGRAM, ["amm_config", u16(7).reverse()]);
    const create = ix(
      "create_amm_config",
      {
        index: 7,
        trade_fee_rate: new BN(2500),
        protocol_fee_rate: new BN(0),
        fund_fee_rate: new BN(0),
        create_pool_fee: new BN(0),
        creator_fee_rate: new BN(0),
      },
      [
        { address: t.signer.address, signer: t.signer, writable: true },
        { address: newConfig, writable: true },
        { address: address("11111111111111111111111111111111") },
      ],
    );
    expect(await both("create_amm_config by a stranger", t.signer, [create], [newConfig])).toBe(custom(6001));
    const update = ix("update_amm_config", { param: 0, value: new BN(1) }, [
      { address: t.signer.address, signer: t.signer },
      { address: p.config, writable: true },
    ]);
    expect(await both("update_amm_config by a stranger", t.signer, [update], [p.config])).toBe(custom(6001));
  });

  it("records prices in the observation ring: a new point, the same point within 15 s, and the wrap at the end", async () => {
    const p = await pool();
    const t = await trader(p);
    const tick = (s: bigint) => {
      for (const vm of vms()) {
        const c = vm.getClock();
        c.unixTimestamp += s;
        vm.setClock(c);
      }
    };
    expect(await both("oracle: first point", t.signer, [swap("swap_base_input", p, t, true, 1_000_000n, 1n)], watchAll(p, t))).toBe("ok");
    tick(5n);
    expect(await both("oracle: within 15 s", t.signer, [swap("swap_base_input", p, t, false, 4_000_000_000n, 1n)], watchAll(p, t))).toBe("ok");
    tick(30n);
    expect(await both("oracle: next point", t.signer, [swap("swap_base_input", p, t, true, 1_000_000n, 1n)], watchAll(p, t))).toBe("ok");
    const end = await pool({ ringAtEnd: true });
    const te = await trader(end);
    expect(await both("oracle: wrap to slot 0", te.signer, [swap("swap_base_input", end, te, true, 1_000_000n, 1n)], watchAll(end, te))).toBe("ok");
  });

  it("takes the creator fee as the pool says: from the input, only token_0, only token_1", async () => {
    for (const on of [0, 1, 2]) {
      const p = await pool({ creatorFee: { rate: 500n, on } });
      const t = await trader(p);
      expect(await both(`creator fee ${on}: input 0→1`, t.signer, [swap("swap_base_input", p, t, true, 2_000_000n, 1n)], watchAll(p, t))).toBe("ok");
      expect(await both(`creator fee ${on}: input 1→0`, t.signer, [swap("swap_base_input", p, t, false, 8_000_000_000n, 1n)], watchAll(p, t))).toBe("ok");
      expect(await both(`creator fee ${on}: output 0→1`, t.signer, [swap("swap_base_output", p, t, true, 10_000_000n, 1_000_000_000n)], watchAll(p, t))).toBe(
        "ok",
      );
      expect(await both(`creator fee ${on}: output 1→0`, t.signer, [swap("swap_base_output", p, t, false, 9_000_000_000n, 300_000n)], watchAll(p, t))).toBe(
        "ok",
      );
    }
  });

  it("trades Token-2022 mints without a transfer fee as the original", async () => {
    const p = await pool({ t22: true });
    const t = await trader(p);
    expect(await both("plain t22 swap_base_output", t.signer, [swap("swap_base_output", p, t, true, 10_000_000n, 1_000_000_000n)], watchAll(p, t))).toBe("ok");
    expect(await both("plain t22 deposit", t.signer, [liquidity("deposit", p, t, 1_000_000n, 10n ** 12n, 10n ** 15n)], watchAll(p, t))).toBe("ok");
    expect(await both("plain t22 zero out", t.signer, [swap("swap_base_output", p, t, true, 1_000n, 0n)], watchAll(p, t))).toBe(custom(2505));
  });

  /** A config written in both VMs (creating one needs Raydium's admin), with a pool creation fee. */
  async function configWith(createPoolFee: bigint, disabled = false) {
    const index = Math.floor(Math.random() * 60_000);
    const [config, bump] = await pda(PROGRAM, ["amm_config", u16(index).reverse()]);
    const owner = (await generateKeyPairSigner()).address;
    write(
      config,
      Buffer.concat([
        disc("AmmConfig"),
        u8(bump),
        u8(disabled ? 1 : 0),
        u16(index),
        u64(2500n),
        u64(120_000n),
        u64(40_000n),
        u64(createPoolFee),
        key(owner),
        key(owner),
        u64(0n),
        u64(0n),
        Buffer.alloc(8 * 14),
      ]),
    );
    return config;
  }
  /** The pool creation fee account (Raydium's, a wrapped-SOL account) in both VMs. */
  const FEE_ACCOUNT = address("DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8");
  const NATIVE = address("So11111111111111111111111111111111111111112");
  beforeAll(async () => {
    const rent = original.minimumBalanceForRentExemption(165n);
    const data = token.getTokenEncoder().encode({
      mint: NATIVE,
      owner: (await generateKeyPairSigner()).address,
      amount: 0n,
      delegate: none(),
      state: token.AccountState.Initialized,
      isNative: some(rent),
      delegatedAmount: 0n,
      closeAuthority: none(),
    });
    for (const vm of vms())
      vm.setAccount({ address: FEE_ACCOUNT, data: new Uint8Array(data), executable: false, lamports: lamports(rent), programAddress: TOKEN, space: 165n });
  });
  async function createPool(opts: {
    createPoolFee?: bigint;
    fee0?: { bps: number; max: bigint };
    fee1?: { bps: number; max: bigint };
    keypair?: boolean;
    unsigned?: boolean;
    swapOrder?: boolean;
    extra?: "delegate";
    disabled?: boolean;
    amounts?: [bigint, bigint];
    variant?: "initialize" | "v2" | "permission";
    /** initialize_v2: none when undefined; initialize_with_permission: must be given. */
    creatorFeeOn?: "BothToken" | "OnlyToken0" | "OnlyToken1";
    /** Remaining accounts (SupportMintAssociated accounts). */
    remaining?: Address[];
    /** A Token-2022 mint with a permanent delegate made beforehand by `creator` (its mint authority). */
    delegateMint?: Address;
    creator?: KeyPairSigner;
  }) {
    const creator = opts.creator ?? (await funded());
    const config = await configWith(opts.createPoolFee ?? 0n, opts.disabled);
    let m0 = await mint(creator, opts.fee0 ? TOKEN_2022 : TOKEN, 6, opts.fee0);
    let m1 = await mint(creator, opts.fee1 || opts.extra ? TOKEN_2022 : TOKEN, 9, opts.fee1);
    if (opts.delegateMint) m1 = { address: opts.delegateMint, program: TOKEN_2022, decimals: 9, fee: undefined };
    else if (opts.extra === "delegate") {
      // A Token-2022 mint with a permanent delegate: not on the pool's list.
      const m = await generateKeyPairSigner();
      const space = t22.getMintSize([{ __kind: "PermanentDelegate", delegate: creator.address }]);
      await setup(creator, [
        getCreateAccountInstruction({
          payer: creator,
          newAccount: m,
          lamports: original.minimumBalanceForRentExemption(BigInt(space)),
          space,
          programAddress: TOKEN_2022,
        }),
        t22.getInitializePermanentDelegateInstruction({ mint: m.address, delegate: creator.address }),
        t22.getInitializeMint2Instruction({ mint: m.address, decimals: 9, mintAuthority: creator.address }),
      ]);
      m1 = { address: m.address, program: TOKEN_2022, decimals: 9, fee: undefined };
    }
    if (Buffer.compare(key(m0.address), key(m1.address)) > 0 !== !!opts.swapOrder) [m0, m1] = [m1, m0];
    const [authority] = await pda(PROGRAM, ["vault_and_lp_mint_auth_seed"]);
    const kp = opts.keypair || opts.unsigned ? await generateKeyPairSigner() : undefined;
    const poolKey = kp ? kp.address : (await pda(PROGRAM, ["pool", config, m0.address, m1.address]))[0];
    const [lp] = await pda(PROGRAM, ["pool_lp_mint", poolKey]);
    const [vault0] = await pda(PROGRAM, ["pool_vault", poolKey, m0.address]);
    const [vault1] = await pda(PROGRAM, ["pool_vault", poolKey, m1.address]);
    const [observation] = await pda(PROGRAM, ["observation", poolKey]);
    const [creatorLp] = await pda(ATA_PROGRAM, [creator.address, TOKEN, lp]);
    const c0 = await account(creator, m0, creator.address, 10n ** 13n);
    const c1 = await account(creator, m1, creator.address, 10n ** 13n);
    const [a0, a1] = opts.amounts ?? [1_000_000_000n, 4_000_000_000_000n];
    const variant = opts.variant ?? "initialize";
    // initialize_with_permission: `creator` pays and signs, the pool's creator is another key.
    const poolCreator = (await generateKeyPairSigner()).address;
    const [permission] = await pda(PROGRAM, ["permission", creator.address]);
    const amounts = { init_amount_0: new BN(a0.toString()), init_amount_1: new BN(a1.toString()), open_time: new BN(0) };
    const args = variant === "initialize" ? amounts : { ...amounts, creator_fee_on: opts.creatorFeeOn === undefined ? null : { [opts.creatorFeeOn]: {} } };
    const init = ix(variant === "v2" ? "initialize_v2" : variant === "permission" ? "initialize_with_permission" : "initialize", args, [
      { address: creator.address, signer: creator, writable: true },
      ...(variant === "permission" ? [{ address: poolCreator }] : []),
      { address: config },
      { address: authority },
      kp && !opts.unsigned ? { address: poolKey, signer: kp, writable: true } : { address: poolKey, writable: true },
      { address: m0.address },
      { address: m1.address },
      { address: lp, writable: true },
      { address: c0, writable: true },
      { address: c1, writable: true },
      { address: creatorLp, writable: true },
      { address: vault0, writable: true },
      { address: vault1, writable: true },
      { address: FEE_ACCOUNT, writable: true },
      { address: observation, writable: true },
      ...(variant === "permission" ? [{ address: permission }] : []),
      { address: TOKEN },
      { address: m0.program },
      { address: m1.program },
      { address: ATA_PROGRAM },
      { address: SYSTEM },
      ...(variant === "initialize" ? [{ address: address("SysvarRent111111111111111111111111111111111") }] : []),
      ...(opts.remaining ?? []).map((a) => ({ address: a })),
    ]);
    return {
      creator,
      poolCreator,
      permission,
      config,
      m0,
      m1,
      pool: poolKey,
      init,
      watch: [poolKey, lp, vault0, vault1, observation, c0, c1, creatorLp, FEE_ACCOUNT],
    };
  }

  it("creates pools as the original: at the PDA or a signing keypair, with a creation fee, with Token-2022 fees", async () => {
    const a = await createPool({});
    expect(await both("initialize", a.creator, [a.init], a.watch)).toBe("ok");
    expect(await both("initialize again", a.creator, [a.init], a.watch)).not.toBe("ok");
    const fee = await createPool({ createPoolFee: 150_000_000n });
    expect(await both("initialize with a creation fee", fee.creator, [fee.init], fee.watch)).toBe("ok");
    const t = await createPool({ fee0: { bps: 150, max: 1_000_000n }, fee1: { bps: 37, max: 10n ** 12n } });
    expect(await both("initialize Token-2022 fee mints", t.creator, [t.init], t.watch)).toBe("ok");
    const k = await createPool({ keypair: true });
    expect(await both("initialize at a keypair", k.creator, [k.init], k.watch)).toBe("ok");
    const u = await createPool({ unsigned: true });
    expect(await both("initialize at an address that did not sign", u.creator, [u.init], u.watch)).toBe(custom(2501));
    const o = await createPool({ swapOrder: true });
    expect(await both("initialize with the mints swapped", o.creator, [o.init], o.watch)).toBe(custom(2003));
    const x = await createPool({ extra: "delegate" });
    expect(await both("initialize with an unsupported extension", x.creator, [x.init], x.watch)).toBe(custom(6007));
    const off = await createPool({ disabled: true });
    expect(await both("initialize under a disabled config", off.creator, [off.init], off.watch)).toBe(custom(6000));
    // Someone sent SOL to the pool's address first: the original tops it up, allocates and assigns.
    const pre = await createPool({});
    const poolAddr = pre.watch[0]!;
    for (const vm of vms()) vm.airdrop(poolAddr, lamports(1_000_000n));
    expect(await both("initialize at a pre-funded address", pre.creator, [pre.init], pre.watch)).toBe("ok");
    const tiny = await createPool({ amounts: [10n, 10n] });
    expect(await both("initialize with too little liquidity", tiny.creator, [tiny.init], tiny.watch)).toBe(custom(6009));
  });

  it("creates pools with initialize_v2 (creator fee off or on) as the original", async () => {
    const off = await createPool({ variant: "v2" });
    expect(await both("initialize_v2, creator fee off", off.creator, [off.init], off.watch)).toBe("ok");
    for (const on of ["BothToken", "OnlyToken0", "OnlyToken1"] as const) {
      const p = await createPool({ variant: "v2", creatorFeeOn: on, createPoolFee: 1_000_000n });
      expect(await both(`initialize_v2, creator fee ${on}`, p.creator, [p.init], p.watch)).toBe("ok");
    }
    const x = await createPool({ variant: "v2", extra: "delegate" });
    expect(await both("initialize_v2 with an unsupported extension", x.creator, [x.init], x.watch)).toBe(custom(6007));
    const o = await createPool({ variant: "v2", swapOrder: true });
    expect(await both("initialize_v2 with the mints swapped", o.creator, [o.init], o.watch)).toBe(custom(2003));
  });

  const permissionIx = (name: "create_permission_pda" | "close_permission_pda", owner: KeyPairSigner, authority: Address, permission: Address) =>
    ix(name, {}, [
      { address: owner.address, signer: owner, writable: true },
      { address: authority },
      { address: permission, writable: true },
      { address: SYSTEM },
    ]);

  it("creates pools with a permission: only Raydium's keys grant it, the payer must hold it", async () => {
    const p = await createPool({ variant: "permission", creatorFeeOn: "OnlyToken0" });
    const watch = [...p.watch, p.permission, signers.permissionOwner.address, signers.admin.address];
    expect(await both("initialize_with_permission without one", p.creator, [p.init], watch)).toBe(custom(3012));
    const stranger = await funded();
    expect(
      await both("create_permission_pda by a stranger", stranger, [permissionIx("create_permission_pda", stranger, p.creator.address, p.permission)], watch),
    ).toBe(custom(6001));
    const owner = signers.permissionOwner;
    expect(await both("create_permission_pda", owner, [permissionIx("create_permission_pda", owner, p.creator.address, p.permission)], watch)).toBe("ok");
    expect(await both("create_permission_pda again", owner, [permissionIx("create_permission_pda", owner, p.creator.address, p.permission)], watch)).not.toBe(
      "ok",
    );
    expect(await both("initialize_with_permission", p.creator, [p.init], watch)).toBe("ok");
    // Another payer's permission does not do.
    const q = await createPool({ variant: "permission", creatorFeeOn: "BothToken" });
    const withPermission = {
      ...q.init,
      accounts: q.init.accounts!.map((m) => (m.address === q.permission ? { ...m, address: p.permission } : m)) as Instruction["accounts"],
    };
    expect(await both("initialize_with_permission with another's", q.creator, [withPermission], q.watch)).toBe(custom(2006));
    expect(
      await both("close_permission_pda by a stranger", stranger, [permissionIx("close_permission_pda", stranger, p.creator.address, p.permission)], watch),
    ).toBe(custom(6001));
    const admin = signers.admin;
    expect(await both("close_permission_pda by the admin", admin, [permissionIx("close_permission_pda", admin, p.creator.address, p.permission)], watch)).toBe(
      "ok",
    );
  });

  /** collect_creator_fee (`creator` signs) or its permissionless form (`payer` signs). */
  async function collectCreator(p: Pool, creator: Address, signer: KeyPairSigner, permissionless: boolean) {
    const [ata0] = await pda(ATA_PROGRAM, [creator, p.m0.program, p.m0.address]);
    const [ata1] = await pda(ATA_PROGRAM, [creator, p.m1.program, p.m1.address]);
    const [share] = await pda(PROGRAM, ["creator_fee_share", creator, p.config]);
    const tail: Meta[] = [
      { address: p.vault0, writable: true },
      { address: p.vault1, writable: true },
      { address: p.m0.address },
      { address: p.m1.address },
      { address: ata0, writable: true },
      { address: ata1, writable: true },
      { address: p.m0.program },
      { address: p.m1.program },
      { address: ATA_PROGRAM },
      { address: SYSTEM },
    ];
    const instruction = permissionless
      ? ix("collect_creator_fee_permissionless", {}, [
          { address: signer.address, signer, writable: true },
          { address: creator },
          { address: p.authority },
          { address: p.pool, writable: true },
          ...tail,
          { address: p.config },
          { address: share },
        ])
      : ix("collect_creator_fee", {}, [
          { address: signer.address, signer, writable: true },
          { address: p.authority },
          { address: p.pool, writable: true },
          { address: p.config },
          ...tail,
          { address: share },
        ]);
    return { instruction, watch: [p.pool, p.vault0, p.vault1, ata0, ata1, share, signer.address] };
  }
  const shareIx = (
    name: "create_creator_fee_share" | "close_creator_fee_share",
    owner: KeyPairSigner,
    creator: Address,
    config: Address,
    share: Address,
    rate?: bigint,
  ) =>
    ix(name, rate === undefined ? {} : { share_rate: new BN(rate.toString()) }, [
      { address: owner.address, signer: owner, writable: true },
      { address: creator },
      { address: config },
      { address: share, writable: true },
      { address: SYSTEM },
    ]);

  it("pays the creator its fees less the protocol's share: the config's, or the creator's own", async () => {
    for (const fees of [undefined, { fee0: { bps: 150, max: 1_000_000n }, fee1: { bps: 37, max: 10n ** 12n } }]) {
      const tag = fees ? "t22 " : "";
      const p = await pool({ creatorFee: { rate: 500n, on: 0 }, shareRate: 100_000n, ...fees });
      const t = await trader(p);
      const trade = async (i: number) => {
        await both(`${tag}creator fee swap ${i}a`, t.signer, [swap("swap_base_input", p, t, true, 3_000_000n, 1n)], watchAll(p, t));
        await both(`${tag}creator fee swap ${i}b`, t.signer, [swap("swap_base_input", p, t, false, 9_000_000_000n, 1n)], watchAll(p, t));
      };
      await trade(0);
      const stranger = await funded();
      const byStranger = await collectCreator(p, stranger.address, stranger, false);
      expect(await both(`${tag}collect_creator_fee by a stranger`, stranger, [byStranger.instruction], byStranger.watch)).toBe(custom(2012));
      // The pool's creator (p.admin): its token accounts are created, then paid at the config's share.
      const c = await collectCreator(p, p.admin.address, p.admin, false);
      expect(await both(`${tag}collect_creator_fee`, p.admin, [c.instruction], c.watch)).toBe("ok");
      expect(await both(`${tag}collect_creator_fee with nothing owed`, p.admin, [c.instruction], c.watch)).toBe(custom(6014));
      // The creator's own share, set by Raydium's share owner.
      const [share] = await pda(PROGRAM, ["creator_fee_share", p.admin.address, p.config]);
      const owner = signers.shareOwner;
      const shareWatch = [share, owner.address];
      expect(
        await both(
          `${tag}create_creator_fee_share by a stranger`,
          stranger,
          [shareIx("create_creator_fee_share", stranger, p.admin.address, p.config, share, 1n)],
          shareWatch,
        ),
      ).toBe(custom(6001));
      expect(
        await both(
          `${tag}create_creator_fee_share above 100%`,
          owner,
          [shareIx("create_creator_fee_share", owner, p.admin.address, p.config, share, 1_000_001n)],
          shareWatch,
        ),
      ).toBe(custom(6003));
      expect(
        await both(
          `${tag}create_creator_fee_share`,
          owner,
          [shareIx("create_creator_fee_share", owner, p.admin.address, p.config, share, 333_333n)],
          shareWatch,
        ),
      ).toBe("ok");
      await trade(1);
      // Anyone may send it; the creator's accounts exist now.
      const payer = await funded();
      const pl = await collectCreator(p, p.admin.address, payer, true);
      expect(await both(`${tag}collect_creator_fee_permissionless`, payer, [pl.instruction], pl.watch)).toBe("ok");
      const wrong = await collectCreator(p, stranger.address, payer, true);
      expect(await both(`${tag}collect_creator_fee_permissionless for another creator`, payer, [wrong.instruction], wrong.watch)).toBe(custom(2012));
      expect(
        await both(
          `${tag}close_creator_fee_share by a stranger`,
          stranger,
          [shareIx("close_creator_fee_share", stranger, p.admin.address, p.config, share)],
          shareWatch,
        ),
      ).toBe(custom(6001));
      expect(
        await both(
          `${tag}close_creator_fee_share`,
          signers.admin,
          [shareIx("close_creator_fee_share", signers.admin, p.admin.address, p.config, share)],
          [share],
        ),
      ).toBe("ok");
      await trade(2);
      expect(await both(`${tag}collect_creator_fee after the close`, p.admin, [c.instruction], c.watch)).toBe("ok");
    }
    // A config whose share is above 100% (written so; update_amm_config refuses it): InvalidInput.
    const bad = await pool({ creatorFee: { rate: 500n, on: 1 }, shareRate: 1_000_001n });
    const t = await trader(bad);
    await both("creator fee swap (bad share)", t.signer, [swap("swap_base_input", bad, t, true, 3_000_000n, 1n)], watchAll(bad, t));
    const c = await collectCreator(bad, bad.admin.address, bad.admin, false);
    expect(await both("collect_creator_fee at a share above 100%", bad.admin, [c.instruction], c.watch)).toBe(custom(6003));
  });

  it("lists a Token-2022 mint for pools, by Raydium's keys only, and takes it off again", async () => {
    const creator = await funded();
    // A Token-2022 mint with a permanent delegate (not on the pool's list of extensions), and an SPL Token mint.
    const m = await generateKeyPairSigner();
    const space = t22.getMintSize([{ __kind: "PermanentDelegate", delegate: creator.address }]);
    await setup(creator, [
      getCreateAccountInstruction({
        payer: creator,
        newAccount: m,
        lamports: original.minimumBalanceForRentExemption(BigInt(space)),
        space,
        programAddress: TOKEN_2022,
      }),
      t22.getInitializePermanentDelegateInstruction({ mint: m.address, delegate: creator.address }),
      t22.getInitializeMint2Instruction({ mint: m.address, decimals: 9, mintAuthority: creator.address }),
    ]);
    const spl = await mint(creator, TOKEN, 6);
    const support = (name: "create_support_mint_associated" | "close_support_mint_associated", owner: KeyPairSigner, mintAddress: Address, entry: Address) =>
      ix(name, {}, [
        { address: owner.address, signer: owner, writable: true },
        { address: mintAddress },
        { address: entry, writable: true },
        { address: SYSTEM },
      ]);
    const [entry] = await pda(PROGRAM, ["support_mint", m.address]);
    const [splEntry] = await pda(PROGRAM, ["support_mint", spl.address]);
    const owner = signers.supportOwner;
    const watch = [entry, owner.address];
    expect(
      await both("create_support_mint_associated by a stranger", creator, [support("create_support_mint_associated", creator, m.address, entry)], watch),
    ).toBe(custom(6000));
    expect(
      await both(
        "create_support_mint_associated for an SPL Token mint",
        owner,
        [support("create_support_mint_associated", owner, spl.address, splEntry)],
        [splEntry],
      ),
    ).toBe(custom(6000));
    const before = await createPool({ variant: "v2", creator, delegateMint: m.address, remaining: [entry] });
    expect(await both("initialize_v2 before the mint is listed", creator, [before.init], before.watch)).toBe(custom(6007));
    expect(await both("create_support_mint_associated", owner, [support("create_support_mint_associated", owner, m.address, entry)], watch)).toBe("ok");
    expect(await both("initialize_v2 with a listed mint", creator, [before.init], before.watch)).toBe("ok");
    const unlisted = await createPool({ variant: "v2", creator, delegateMint: m.address });
    expect(await both("initialize_v2 without the list entry", creator, [unlisted.init], unlisted.watch)).toBe(custom(6007));
    expect(
      await both("close_support_mint_associated by a stranger", creator, [support("close_support_mint_associated", creator, m.address, entry)], watch),
    ).toBe(custom(6000));
    expect(
      await both("close_support_mint_associated", signers.admin, [support("close_support_mint_associated", signers.admin, m.address, entry)], [entry]),
    ).toBe("ok");
  });

  it("sweeps lamports above rent from the pool authority's token accounts and the program's accounts", async () => {
    const p = await pool({ fee1: { bps: 37, max: 10n ** 12n } });
    const t = await trader(p);
    // Wrapped SOL held by the pool authority, and lamports sent to a vault, the LP mint, the pool and its observation account.
    const wsol = await generateKeyPairSigner();
    const NATIVE_MINT = address("So11111111111111111111111111111111111111112");
    await setup(t.signer, [
      getCreateAccountInstruction({
        payer: t.signer,
        newAccount: wsol,
        lamports: original.minimumBalanceForRentExemption(165n) + 5_000_000n,
        space: 165,
        programAddress: TOKEN,
      }),
      token.getInitializeAccount3Instruction({ account: wsol.address, mint: NATIVE_MINT, owner: p.authority }) as Instruction,
    ]);
    for (const vm of vms()) for (const a of [p.vault0, p.vault1, p.lp, p.pool, p.observation, wsol.address]) vm.airdrop(a, lamports(7_777_777n));
    const sweep = (wallet: KeyPairSigner, rest: Address[]) =>
      ix("collect_excess_lamports", {}, [
        { address: wallet.address, signer: wallet, writable: true },
        { address: p.authority },
        { address: TOKEN },
        { address: TOKEN_2022 },
        ...rest.map((a) => ({ address: a, writable: true })),
      ]);
    const watch = [p.vault0, p.vault1, p.lp, p.pool, p.observation, wsol.address, signers.lamportsOwner.address, signers.admin.address];
    expect(await both("collect_excess_lamports by a stranger", t.signer, [sweep(t.signer, [p.pool])], watch)).toBe(custom(6001));
    expect(await both("collect_excess_lamports: program accounts", signers.lamportsOwner, [sweep(signers.lamportsOwner, [p.pool, p.observation])], watch)).toBe(
      "ok",
    );
    expect(await both("collect_excess_lamports: nothing left", signers.lamportsOwner, [sweep(signers.lamportsOwner, [p.pool])], watch)).toBe("ok");
    // WithdrawExcessLamports from a token account of each program and from a mint; SyncNative + UnwrapLamports from wrapped SOL.
    const [splVault, t22Vault] = p.m0.program === TOKEN ? [p.vault0, p.vault1] : [p.vault1, p.vault0];
    const admin = signers.admin;
    expect(await both("collect_excess_lamports: SPL Token vault", admin, [sweep(admin, [splVault])], watch)).toBe("ok");
    expect(await both("collect_excess_lamports: Token-2022 vault", admin, [sweep(admin, [t22Vault])], watch)).toBe("ok");
    expect(await both("collect_excess_lamports: LP mint", admin, [sweep(admin, [p.lp])], watch)).toBe("ok");
    expect(await both("collect_excess_lamports: wrapped SOL", admin, [sweep(admin, [wsol.address])], watch)).toBe("ok");
    // A token account the pool authority does not own: the token program refuses (OwnerMismatch).
    const traderAccount = p.m0.program === TOKEN ? t.a0 : t.a1;
    expect(await both("collect_excess_lamports: a trader's account", admin, [sweep(admin, [traderAccount])], [...watch, traderAccount])).toBe(custom(4));
  });

  // Random swaps both ways, deposits, withdrawals and fee collections over time, in an SPL Token pool and a pool of
  // Token-2022 fee mints, each with the creator fee on in a random mode: the same in both. Choices and amounts come
  // from the seed (keys are fresh each run); reproduce with FUZZ_SEED=<seed>, lengthen with CP_FUZZ_STEPS=<n>.
  it("fuzz: random swaps, liquidity changes and fee collections behave the same", async () => {
    const SEED = BigInt(process.env.FUZZ_SEED ?? Date.now());
    const STEPS = Number(process.env.CP_FUZZ_STEPS ?? 120);
    let x = (SEED ^ 0x3c6ef372fe94f82bn) & 0xffff_ffff_ffff_ffffn || 1n;
    const next = () => {
      x ^= x >> 12n;
      x ^= (x << 25n) & 0xffff_ffff_ffff_ffffn;
      x ^= x >> 27n;
      return (x * 0x2545f4914f6cdd1dn) & 0xffff_ffff_ffff_ffffn;
    };
    const int = (n: number) => Number(next() % BigInt(n));
    const chance = (percent: number) => int(100) < percent;
    /** 1 to 10^digits, spread evenly over orders of magnitude. */
    const amount = (digits: number) => 1n + (next() % 10n ** BigInt(1 + int(digits)));
    // The fuzz's transactions are not in the counts and compute units the case study gives.
    const [keys, compared0, events0] = [new Set(Object.keys(cu)), compared, eventsCompared];
    const pools = [
      await pool({ creatorFee: { rate: BigInt(1 + int(5000)), on: int(3) }, shareRate: BigInt(int(1_000_001)) }),
      await pool({
        creatorFee: { rate: BigInt(1 + int(5000)), on: int(3) },
        shareRate: BigInt(int(1_000_001)),
        fee0: { bps: 1 + int(500), max: amount(9) },
        fee1: { bps: 1 + int(500), max: amount(12) },
      }),
    ];
    const traders = [await trader(pools[0]!, 10n ** 15n, 10n ** 18n), await trader(pools[1]!, 10n ** 15n, 10n ** 18n)];
    const stats: Record<string, Record<string, number>> = {};
    const count = (op: string, o: string) => {
      const k = o === "ok" ? "ok" : (/code: (\d+)/.exec(o)?.[1] ?? "other");
      (stats[op] ??= {})[k] = (stats[op]![k] ?? 0) + 1;
    };
    for (let step = 0; step < STEPS; step++) {
      const which = int(2);
      const [p, t] = [pools[which]!, traders[which]!];
      const label = (what: string) => `fuzz step ${step} (seed ${SEED}, pool ${which}): ${what}`;
      const elapsed = chance(30) ? BigInt(int(60)) : 0n;
      for (const vm of vms()) {
        const c = vm.getClock();
        c.unixTimestamp += elapsed;
        vm.setClock(c);
      }
      const op = int(20);
      if (op < 10) {
        const name = chance(60) ? "swap_base_input" : "swap_base_output";
        const zeroForOne = chance(50);
        const [a, b] = name === "swap_base_input" ? [amount(13), chance(15) ? amount(13) : 0n] : [chance(15) ? amount(13) : 10n ** 18n, amount(12)];
        count(name, await both(label(`${name} ${zeroForOne ? "0→1" : "1→0"} ${a} ${b}`), t.signer, [swap(name, p, t, zeroForOne, a, b)], watchAll(p, t)));
      } else if (op < 13) {
        const lp = amount(11);
        const [a, b] = chance(15) ? [amount(12), amount(14)] : [10n ** 15n, 10n ** 18n];
        count("deposit", await both(label(`deposit ${lp} max ${a}/${b}`), t.signer, [liquidity("deposit", p, t, lp, a, b)], watchAll(p, t)));
      } else if (op < 16) {
        const lp = amount(11);
        const [a, b] = chance(15) ? [amount(9), amount(12)] : [0n, 0n];
        count("withdraw", await both(label(`withdraw ${lp} min ${a}/${b}`), t.signer, [liquidity("withdraw", p, t, lp, a, b)], watchAll(p, t)));
      } else if (op < 18) {
        const permissionless = chance(50);
        const payer = permissionless ? t.signer : p.admin;
        const c = await collectCreator(p, p.admin.address, payer, permissionless);
        count("collect_creator_fee", await both(label(`collect_creator_fee${permissionless ? "_permissionless" : ""}`), payer, [c.instruction], c.watch));
      } else {
        const fund = chance(50);
        const owner = fund ? p.fundOwner : p.protocolOwner;
        const [r0, r1] = [await account(p.admin, p.m0, owner.address, 0n), await account(p.admin, p.m1, owner.address, 0n)];
        const [a, b] = [chance(50) ? amount(8) : 2n ** 64n - 1n, chance(50) ? amount(11) : 2n ** 64n - 1n];
        const instruction = ix(
          fund ? "collect_fund_fee" : "collect_protocol_fee",
          { amount_0_requested: new BN(a.toString()), amount_1_requested: new BN(b.toString()) },
          [
            { address: owner.address, signer: owner },
            { address: p.authority },
            { address: p.pool, writable: true },
            { address: p.config },
            { address: p.vault0, writable: true },
            { address: p.vault1, writable: true },
            { address: p.m0.address },
            { address: p.m1.address },
            { address: r0, writable: true },
            { address: r1, writable: true },
            { address: TOKEN },
            { address: TOKEN_2022 },
          ],
        );
        count(
          fund ? "collect_fund_fee" : "collect_protocol_fee",
          await both(label(`collect ${fund ? "fund" : "protocol"} ${a}/${b}`), owner, [instruction], [p.pool, p.vault0, p.vault1, r0, r1]),
        );
      }
    }
    console.log(`cp-swap fuzz (seed ${SEED}): ${STEPS} steps`, JSON.stringify(stats));
    for (const k of Object.keys(cu)) if (!keys.has(k)) delete cu[k];
    [compared, eventsCompared] = [compared0, events0];
  });

  it("reports compute units side by side", () => {
    const rows = Object.entries(cu).map(([k, [o, t]]) => `${k.padEnd(40)} ${String(o).padStart(8)} ${String(t).padStart(8)}`);
    console.log(["instruction".padEnd(40) + " original  TypeSOL", ...rows].join("\n"));
    expect(rows.length).toBeGreaterThan(0);
    expect(compared).toBe(136); // as docs/case-study-raydium-cp-swap.md says
    expect(eventsCompared).toBe(13 + 4 + 12 + 2 + 13); // one per successful swap, deposit and withdrawal, byte for byte
  });
});
