import { BorshCoder, type Idl } from "@anchor-lang/core";
import { type Address, generateKeyPairSigner, getAddressEncoder, lamports } from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { executable } from "../../src/compiler/sbpf/executable.js";
import { decode as decodeText, IMM, type Instruction } from "../../src/compiler/sbpf/isa.js";
import { reuseSum, simplifyGuards, preserveEntryZero } from "../../src/compiler/sbpf/operations.js";
import { build } from "../../src/compiler/index.js";
import { acct, BN, customError, expectOk, fundedSigner, ix, type Meta, pda, send, SYSTEM_PROGRAM, TOKEN_2022, TOKEN_PROGRAM } from "../harness.js";

const llvm = process.env.TYPEHELM_V3_LLVM ?? process.env.TYPESOL_V3_LLVM;
const flow = "\nconst SBPF_V3_DIRECT=true;\nconst SBPF_V3_FLOW=true;\n";
const finance = flow + "const SBPF_V3_FINANCE=true;\n";
const fusion = finance + "const SBPF_V3_FUSION=true;\n";
const dispatch = fusion + "const SBPF_V3_DISPATCH=true;\n";
const decode = dispatch + "const SBPF_V3_DECODE=true;\n";
const reduce = decode + "const SBPF_V3_REDUCE=true;\n";
const abi = reduce + "const SBPF_V3_ABI=true;\n";
const fixed = abi + "const SBPF_V3_FIXED=true;\n";
const pool = fixed + "const SBPF_V3_POOL=true;\n";
const div = pool + "const SBPF_V3_DIV=true;\n";
const claim = div + "const SBPF_V3_CLAIM=true;\n";
const ops = claim + "const SBPF_V3_OPS=true;\n";
const settle = ops + "const SBPF_V3_SETTLE=true;\n";
const pack = settle + "const SBPF_V3_PACK=true;\n";
const trim = pack + "const SBPF_V3_TRIM=true;\n";
const small = trim + "const SBPF_V3_SMALL=true;\n";
const guard = trim + "const SBPF_V3_GUARD=true;\n";
const signerFirst = guard + "const SBPF_V3_SIGNER_FIRST=true;\n";
const short = signerFirst + "const SBPF_V3_SMALL=true;\n";
const blend = signerFirst + "const SBPF_V3_BLEND=true;\n";
const tight = blend + "const SBPF_V3_SMALL=true;\n";
const tune = blend + "const SBPF_V3_TUNE=true;\n";
const lite = tune + "const SBPF_V3_SMALL=true;\n";
const fold = tune + "const SBPF_V3_FOLD=true;\n";
const entryProfile = fold + "const SBPF_V3_ENTRY=true;\n";
const entrySmall = entryProfile + "const SBPF_V3_SMALL=true;\n";
const scaleProfile = entryProfile + "const SBPF_V3_SCALE=true;\n";
const scaleSmall = scaleProfile + "const SBPF_V3_SMALL=true;\n";
const foldedSmall = fold + "const SBPF_V3_SMALL=true;\n";
const raw = abi + "const SBPF_V3_RAW=true;\n";
const compact = "\nconst SBPF_V3_NATIVE=true;\nconst COMPACT_ERRORS=true;\n";
const max = (1n << 64n) - 1n;

describe("direct flow guard folding", () => {
  const ins = (op: number, dst = 0, src = 0, imm = 0, target?: number): Instruction => ({ op, dst, src, imm, off: 0, target });
  it("preserves entry zero while keeping the selector live on other arms", () => {
    const code = [
      ins(0x79, 0, 1),
      ins(0x55, 0, 0, 10, 4),
      ins(IMM, 0),
      ins(0x95),
      ins(0x25, 0, 0, 12, 7),
      ins(IMM, 0),
      ins(0x95),
      ins(IMM, 0, 0, 1),
      ins(0x95),
    ];
    preserveEntryZero(code);
    expect(code).toHaveLength(8);
    expect(code[0].dst).not.toBe(0);
    expect(code[1].dst).toBe(code[0].dst);
    expect(code[3].dst).toBe(code[0].dst);
    expect(code[1].target).toBe(3);
    expect(code[3].target).toBe(6);
    expect(code[2].op).toBe(0x95);
  });
  it("does not rename a read of the initial return value", () => {
    const code = [ins(0x7b, 1, 0), ins(IMM, 0), ins(0x95)];
    preserveEntryZero(code);
    expect(code).toEqual([ins(0x7b, 1, 0), ins(IMM, 0), ins(0x95)]);
  });
  it("keeps the explicit zero at calls, joins and nonzero returns", () => {
    for (const code of [
      [ins(0x85), ins(IMM, 0), ins(0x95)],
      [ins(0x15, 1, 0, 0, 2), ins(IMM, 0, 0, 3), ins(IMM, 0), ins(0x95)],
      [ins(IMM, 0, 0, 42), ins(0x95)],
      [ins(0x55, 0, 0, 2, 4), ins(0x55, 0, 0, 1, 4), ins(IMM, 0), ins(0x95), ins(0x7b, 1, 0), ins(IMM, 0), ins(0x95)],
    ]) {
      const before = structuredClone(code);
      preserveEntryZero(code);
      expect(code).toEqual(before);
    }
  });
  it("drops an impossible underflow only on the guarded path", () => {
    const make = () => [ins(0x3d, 1, 2, 0, 4), ins(0xbf, 0, 2), ins(0xad, 0, 1), ins(0x1f, 0, 1), ins(0x95)];
    const code = make();
    simplifyGuards(code, 0);
    expect(code.map((i) => i.op)).toEqual([0x3d, 0xbf, 0x1f, 0x95]);
    expect(code[0].target).toBe(3);
    for (const target of [2, 3]) {
      const joined = [ins(0x15, 4, 0, 0, target), ...make()];
      joined[1].target = 5;
      simplifyGuards(joined, 0);
      expect(joined.some((i) => i.op === 0xad)).toBe(true);
    }
  });
  it("retains a division guard if the input is different or the divisor is zero", () => {
    for (const [source, divisor, keep] of [
      [0, 20, 0],
      [1, 20, 1],
      [0, 0, 1],
    ]) {
      const code = [ins(0xbf, 2, source), ins(0x37, 2, 0, divisor), ins(0xad, 0, 2), ins(0x1f, 0, 2), ins(0x95)];
      simplifyGuards(code, 0);
      expect(code.filter((i) => i.op === 0xad)).toHaveLength(keep);
    }
  });
  it("keeps the fifth syscall argument and the fourth helper argument", () => {
    for (const [kind, reg] of [
      [0, 5],
      [1, 4],
    ]) {
      const code = [ins(0xbf, reg, 7), ins(0x85, 0, kind), ins(0x95)];
      simplifyGuards(code, 0);
      expect(code[0].op).toBe(0xbf);
    }
  });
});

describe("raw input sum reuse", () => {
  function program(): Instruction[] {
    const load = (dst: number, off: number) => ({ op: 0x79, dst, src: 1, off, imm: 0 });
    const add = { op: 0x0f, dst: 0, src: 5, off: 0, imm: 0 };
    return [
      load(2, 8),
      load(3, 16),
      load(4, 24),
      { ...add, op: 0x15, dst: 2, src: 0, target: 5 },
      { ...add, op: IMM, dst: 6, src: 0 },
      { ...add, op: 0x27, dst: 2, src: 0, imm: 7 },
      load(0, 8),
      load(5, 16),
      { ...add },
      load(5, 24),
      { ...add },
      { ...add, op: 0x95, dst: 0, src: 0 },
    ];
  }
  it("keeps both incoming paths and saves a slot", () => {
    const code = program();
    reuseSum(code, 0);
    expect(code).toHaveLength(11);
    expect(code[3].target).toBe(5);
    expect(code.slice(5, 8).map((i) => [i.op, i.src])).toEqual([
      [0xbf, 2],
      [0x0f, 3],
      [0x0f, 4],
    ]);
    expect(code[9]).toMatchObject({ op: 0xbf, src: code[5].dst, dst: 0 });
  });
  it.each(["incoming", "store", "call", "clobber", "live", "base"])("keeps reloads across %s", (kind) => {
    const code = program();
    if (kind === "incoming") code[3].target = 7;
    if (kind === "store") code[4] = { ...code[4], op: 0x7b, dst: 1, src: 2, off: 8 };
    if (kind === "call") code[4] = { ...code[4], op: 0x85, dst: 0 };
    if (kind === "clobber") code[4].dst = 3;
    if (kind === "base") code[4].dst = 1;
    if (kind === "live") code.splice(11, 0, { ...code[10] });
    const before = structuredClone(code);
    reuseSum(code, 0);
    expect(code).toEqual(before);
  });
});
const cell = `import {type Mut,type Signer,type AccountInfo,type SystemProgram,type u64,require,mulDivCeil} from "typehelm";
/** @discriminator 0x2b00000000000000 */
export interface Cell { value:u64; }`;
const payment =
  cell +
  `
export function pay(from:Mut<Signer>,to:Mut<AccountInfo>,state:Mut<Cell>,system:SystemProgram,n:u64):u64 {
 if(n===0n)return state.value;
 require(n===1n || 100n/n>0n,"limit");
 let cost=n;
 if(n>10n){cost+=mulDivCeil(n,1n,10n);}else{cost+=1n;}
 state.value+=cost;
 const before=to.lamports;
 system.transfer(from,to,cost);
 return to.lamports-before;
}`;

async function deploy(source: string, flags = flow, expected = "direct", legacyLoader = false) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "typehelm-flow-"));
  try {
    const file = path.join(dir, "flow.ts");
    writeFileSync(file, source + flags);
    const programId = (await generateKeyPairSigner()).address;
    const out = build(file, dir, programId, { sbpf: "v3" });
    expect(out.manifest.directV3?.status).toBe(expected);
    const idl = out.idl as unknown as Idl;
    if (flags.startsWith(abi) && expected === "direct") {
      const packed = readFileSync(out.soPath);
      const segments = packed.readUInt16LE(56);
      expect([1, 2]).toContain(segments);
      if (segments === 1) expect(flags.startsWith(settle)).toBe(true);
      const header = segments === 1 ? 64 : 120;
      expect(out.manifest.compactElf?.bytesSaved).toBe(segments === 1 ? 352 : 288);
      expect(packed.readBigUInt64LE(40)).toBe(0n);
      expect(packed.subarray(58, 64)).toEqual(Buffer.alloc(6));
      expect(packed.readBigUInt64LE(header + 8) + packed.readBigUInt64LE(header + 32)).toBe(BigInt(packed.length));
    }
    const svm = new LiteSVM();
    if (legacyLoader) {
      // Modern LiteSVM supplies r2 even when the old feature is disabled.
      // Prepend one instruction to a test copy of the direct ELF. All
      // original relative branch and call displacements stay the same.
      const elf = readFileSync(out.soPath);
      const segment = (header: number) => {
        const offset = Number(elf.readBigUInt64LE(header + 8));
        return elf.subarray(offset, offset + Number(elf.readBigUInt64LE(header + 32)));
      };
      const code = decodeText(segment(elf.readUInt16LE(56) === 1 ? 64 : 120))!;
      // Short token programs walk all records. Signer-first programs may
      // check the count and signature before testing the loader pointer.
      if (flags.startsWith(short) && code[0].op === 0x79) expect(code[0]).toMatchObject({ src: 1, off: 0 });
      else if (flags.startsWith(signerFirst)) expect(code.slice(0, 5)).toContainEqual(expect.objectContaining({ op: 0x15, dst: 2, imm: 0 }));
      else expect(code[0]).toMatchObject({ op: 0x15, dst: 2, imm: 0 });
      for (const ins of code) if (ins.target !== undefined) ins.target++;
      code.unshift({ op: IMM, dst: 2, src: 0, off: 0, imm: 0 });
      svm.addProgram(programId, Uint8Array.from(executable(code, elf.readUInt16LE(56) === 1 ? Buffer.alloc(0) : segment(64))!));
    } else svm.addProgramFromFile(programId, out.soPath);
    const payer = await fundedSigner(svm);
    const set = (address: Address, data: Buffer, programAddress = programId) =>
      svm.setAccount({
        address,
        data: new Uint8Array(data),
        executable: false,
        lamports: lamports(10_000_000n),
        programAddress,
        space: BigInt(data.length),
      });
    return { svm, idl, programId, payer, set, coder: new BorshCoder(idl) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function bytes(n: bigint) {
  const data = Buffer.alloc(16);
  data.writeBigUInt64LE(43n);
  data.writeBigUInt64LE(n, 8);
  return data;
}
const key = async () => (await generateKeyPairSigner()).address;

describe("direct v3 account and transfer lowering", () => {
  for (const flags of [
    flow,
    flow + compact,
    fusion,
    fusion + compact,
    dispatch,
    dispatch + compact,
    decode,
    decode + compact,
    reduce,
    reduce + compact,
    abi,
    abi + compact,
    fixed,
    fixed + compact,
    pool,
    pool + compact,
    div,
    div + compact,
    claim,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    guard,
    guard + compact,
    short,
    short + compact,
    blend,
    blend + compact,
    tight,
    tight + compact,
    tune,
    tune + compact,
    lite,
    lite + compact,
    fold,
    fold + compact,
    foldedSmall,
    foldedSmall + compact,
    entryProfile,
    entryProfile + compact,
    entrySmall,
    entrySmall + compact,
    scaleProfile,
    scaleProfile + compact,
    scaleSmall,
    scaleSmall + compact,
    ...(llvm ? ["\nconst SBPF_V3_DIRECT=true;\n"] : []),
  ]) {
    const mode = flags.startsWith(scaleProfile)
      ? `scale${flags.startsWith(scaleSmall) ? " small" : ""}${flags.endsWith(compact) ? " compact" : ""}`
      : flags.startsWith(guard)
        ? (flags.startsWith(entrySmall)
            ? "entry-small"
            : flags.startsWith(entryProfile)
              ? "entry"
              : flags.startsWith(foldedSmall)
                ? "folded-small"
                : flags.startsWith(fold)
                  ? "fold"
                  : flags.startsWith(lite)
                    ? "lite"
                    : flags.startsWith(tune)
                      ? "tune"
                      : flags.startsWith(tight)
                        ? "tight"
                        : flags.startsWith(blend)
                          ? "blend"
                          : flags.startsWith(short)
                            ? "short"
                            : "guarded") + (flags.endsWith(compact) ? " compact" : "")
        : flags.startsWith(trim)
          ? flags.endsWith(compact)
            ? "trimmed compact"
            : "trimmed"
          : flags.startsWith(pack)
            ? flags.endsWith(compact)
              ? "packed compact"
              : "packed"
            : flags.startsWith(settle)
              ? flags.includes("COMPACT")
                ? "settlement compact"
                : "settlement"
              : flags.startsWith(ops)
                ? flags.includes("COMPACT")
                  ? "operations compact"
                  : "operations"
                : flags.startsWith(claim)
                  ? flags.includes("COMPACT")
                    ? "claims compact"
                    : "claims"
                  : flags.startsWith(div)
                    ? flags.includes("COMPACT")
                      ? "division compact"
                      : "division"
                    : flags.startsWith(pool)
                      ? flags.includes("COMPACT")
                        ? "pool compact"
                        : "pool"
                      : flags.startsWith(fixed)
                        ? flags.includes("COMPACT")
                          ? "fixed compact"
                          : "fixed"
                        : flags.startsWith(abi)
                          ? flags.includes("COMPACT")
                            ? "packed compact"
                            : "packed"
                          : flags.startsWith(reduce)
                            ? flags.includes("COMPACT")
                              ? "reduce compact"
                              : "reduce"
                            : flags.startsWith(decode)
                              ? flags.includes("COMPACT")
                                ? "decode compact"
                                : "decode"
                              : flags.startsWith(dispatch)
                                ? flags.includes("COMPACT")
                                  ? "dispatch compact"
                                  : "dispatch"
                                : flags.startsWith(fusion)
                                  ? flags.includes("COMPACT")
                                    ? "fused compact"
                                    : "fused"
                                  : flags === flow
                                    ? "direct"
                                    : flags.includes("COMPACT")
                                      ? "native compact"
                                      : "LLVM fallback";
    it("branches, reads live balances and rolls back a failed transfer in " + mode, async () => {
      const d = await deploy(payment, flags, mode === "LLVM fallback" ? "fallback" : "direct");
      const { svm, payer, set } = d;
      const sender = await fundedSigner(svm),
        receiver = await fundedSigner(svm),
        state = await key();
      const from = { address: sender.address, signer: sender, writable: true },
        to = { address: receiver.address, writable: true };
      const ledger = { address: state, writable: true },
        system = { address: SYSTEM_PROGRAM };
      const keys = [from, to, ledger, system];
      const pay = (n: number, list: Meta[] = keys) => send(svm, payer, [ix(d, "pay", { n: new BN(n) }, list)]);
      const stored = () => Buffer.from(acct(svm, state).data).readBigUInt64LE(8);
      set(state, bytes(7n));
      const initial = acct(svm, to.address).lamports;
      for (const [n, result] of [
        [0, 7],
        [1, 2],
        [11, 13],
        [100, 110],
      ]) {
        const tx = expectOk(await pay(n, [...keys, to]));
        expect(Buffer.from(tx.returnData().data()).readBigUInt64LE()).toBe(BigInt(result));
      }
      expect(stored()).toBe(132n);
      expect(acct(svm, to.address).lamports - initial).toBe(125n);
      expect(customError(await pay(101))).toBe(6000);
      expect(customError(await pay(1, [{ address: from.address, writable: true }, to, ledger, system]))).toBe(3010);
      expect(customError(await pay(1, [from, from, ledger, system]))).toBe(2040);
      expect(customError(await pay(1, [from, to, { address: state }, system]))).toBe(2000);
      expect(customError(await pay(1, [from, to, ledger, to]))).toBe(3008);
      expect(customError(await pay(1, [from, to]))).toBe(3005);
      set(state, bytes(0n), SYSTEM_PROGRAM);
      expect(customError(await pay(1))).toBe(3007);
      set(state, Buffer.alloc(8));
      expect(customError(await pay(1))).toBe(3003);
      set(state, Buffer.alloc(16));
      expect(customError(await pay(1))).toBe(3002);
      set(state, bytes(max));
      expect(customError(await pay(1))).toBe(5100);
      expect(stored()).toBe(max);
      set(state, bytes(5n));
      set(sender.address, Buffer.alloc(0), d.programId);
      const failed = await pay(3);
      expect(failed).toBeInstanceOf(FailedTransactionMetadata);
      expect(
        (failed as FailedTransactionMetadata)
          .meta()
          .logs()
          .some((s) => s.includes(SYSTEM_PROGRAM + " invoke")),
      ).toBe(true);
      expect(stored()).toBe(5n);
      expect(acct(svm, to.address).lamports - initial).toBe(125n);
    });
  }

  it.each([
    flow,
    finance,
    fusion,
    dispatch,
    decode,
    reduce,
    abi,
    fixed,
    pool,
    div,
    claim,
    ops,
    settle,
    pack,
    trim,
    tune,
    lite,
    fold,
    foldedSmall,
    entryProfile,
    entrySmall,
    scaleProfile,
    scaleSmall,
  ])("checks every token owner and extension before reading amounts, profile %#", async (flags) => {
    const d = await deploy(
      `import {type TokenAccount,type u64} from "typesol";
export function total(a:TokenAccount,b:TokenAccount):u64 {return a.amount+b.amount;}`,
      flags + compact,
    );
    const { svm, payer, set } = d;
    const x = await key(),
      y = await key();
    const token = (address: Address, owner: Address, size = 165, ext = 2, state = 1) => {
      const data = Buffer.alloc(size);
      data.writeBigUInt64LE(9n, 64);
      data[108] = state;
      if (size > 165) data[165] = ext;
      set(address, data, owner);
    };
    const run = (other = y) => send(svm, payer, [ix(d, "total", {}, [{ address: x }, { address: other }])]);
    token(x, TOKEN_2022, 170);
    token(y, TOKEN_2022);
    for (const tx of [await run(), await run(x)]) {
      expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe(18n);
    }
    for (const owner of [TOKEN_PROGRAM, TOKEN_2022]) {
      token(x, owner);
      token(y, owner, 165, 2, 0);
      expect(customError(await run())).toBe(3003);
      token(y, owner, 355);
      expect(customError(await run())).toBe(3003);
      token(y, owner, 166, 1);
      expect(customError(await run())).toBe(3003);
      token(y, d.programId);
      expect(customError(await run())).toBe(3007);
    }
  });
  it.each([
    flow,
    finance,
    fusion,
    dispatch,
    decode,
    reduce,
    abi,
    fixed,
    pool,
    div,
    claim,
    ops,
    settle,
    pack,
    trim,
    tune,
    lite,
    fold,
    foldedSmall,
    entryProfile,
    entrySmall,
    scaleProfile,
    scaleSmall,
  ])("checks canonical PDA seeds, signs a token transfer and reads the updated amount, profile %#", async (flags) => {
    const d = await deploy(
      `import {type Signer,type Mut,type AccountInfo,type TokenAccount,type TokenProgram,type u64,findProgramAddressBump,programId,requirePda,require} from "typehelm";
export function payout(owner:Signer,vault:AccountInfo,src:Mut<TokenAccount>,dest:Mut<TokenAccount>,spl:TokenProgram,n:u64):u64{
 const bump=findProgramAddressBump(["escrow",owner.key],programId());
 requirePda(vault,["escrow",owner.key],bump);
 require(src.owner===vault.key && dest.owner===owner.key && src.mint===dest.mint && !src.isFrozen,"invalid");
 spl.transfer(src,dest,vault,n,["escrow",owner.key,bump]);
 return dest.amount;
}`,
      flags + compact,
    );
    const { svm, payer, set, programId } = d;
    const owner = await fundedSigner(svm),
      src = await key(),
      dest = await key(),
      mint = await key();
    const [vault] = await pda(programId, ["escrow", owner.address]);
    set(vault, Buffer.alloc(0));
    const enc = getAddressEncoder();
    for (const [address, auth] of [
      [src, vault],
      [dest, owner.address],
    ]) {
      const data = Buffer.alloc(165);
      data.set(enc.encode(mint));
      data.set(enc.encode(auth), 32);
      data.writeBigUInt64LE(10n, 64);
      data[108] = 1;
      set(address, data, TOKEN_PROGRAM);
    }
    const run = (address = vault) =>
      send(svm, payer, [
        ix(d, "payout", { n: new BN(3) }, [
          { address: owner.address, signer: owner },
          { address },
          { address: src, writable: true },
          { address: dest, writable: true },
          { address: TOKEN_PROGRAM },
        ]),
      ]);
    expect(customError(await run(payer.address))).toBe(2006);
    if (flags === lite || flags === tune || flags === fold || flags === foldedSmall || flags === entrySmall || flags.startsWith(entryProfile)) {
      // Check each byte of both operands. The last word uses subtraction
      // in the small comparator, including when only its top bit differs.
      for (const address of [src, dest]) {
        const original = Buffer.from(acct(svm, address).data);
        for (let i = 0; i < 64; i++) {
          const changed = Buffer.from(original);
          changed[i] ^= 0x80;
          set(address, changed, TOKEN_PROGRAM);
          expect(customError(await run())).toBe(6000);
          expect(Buffer.from(acct(svm, address).data)).toEqual(changed);
        }
        set(address, original, TOKEN_PROGRAM);
      }
    }
    const tx = expectOk(await run());
    expect(Buffer.from(tx.returnData().data()).readBigUInt64LE()).toBe(13n);
    expect(Buffer.from(acct(svm, src).data).readBigUInt64LE(64)).toBe(7n);
  });
  it("keeps branch facts local and checks both boundaries of u64 arithmetic", async () => {
    const d = await deploy(
      cell +
        `
export function math(s:Mut<Cell>,x:u64,y:u64):u64{
 if(x===1n){require(y>0n && y<=10n,"range");return x*y;}
 if(x===2n)return s.value-y;
 if(x===3n)return s.value/y;
 if(x===4n)return s.value%y;
 return x*y;
}`,
    );
    const { svm, payer, set } = d;
    const address = await key();
    set(address, bytes(5n));
    const run = (x: bigint, y: bigint) =>
      send(svm, payer, [ix(d, "math", { x: new BN(x.toString()), y: new BN(y.toString()) }, [{ address, writable: true }])]);
    for (const y of [0n, 11n, max]) expect(customError(await run(1n, y))).toBe(6000);
    expect(customError(await run(2n, 6n))).toBe(5100);
    for (const x of [3n, 4n]) expect(customError(await run(x, 0n))).toBe(5101);
    expect(customError(await run(5n, max))).toBe(5100);
    for (const [x, y, want] of [
      [1n, 10n, 10n],
      [2n, 5n, 0n],
      [3n, 2n, 2n],
      [4n, 2n, 1n],
      [max, 0n, 0n],
      [max, 1n, max],
    ]) {
      expect(
        Buffer.from(
          expectOk(await run(x, y))
            .returnData()
            .data(),
        ).readBigUInt64LE(),
      ).toBe(want);
    }
  });
  if (llvm)
    it("falls back for narrow fields, alias exceptions and unsupported control flow", async () => {
      for (const source of [
        cell.replace("value:u64", "value:u32").replace("type u64", "type u64,type u32") + "\nexport function clear(s:Mut<Cell>):void{s.value=0n;}",
        cell.replace("type Mut", "type Dup,type Mut") + "\nexport function copy(a:Dup<Mut<Cell>>,b:Mut<Cell>):void{a.value=b.value;}",
        cell + "\nexport function take(s:Mut<Cell>):u64{return s.value>0n?s.value:1n;}",
      ])
        await deploy(source, flow, "fallback");
    });
});

const wide = `import {type u64,mulDiv,mulDivCeil} from "typehelm";
export function calc(x:u64,y:u64,d:u64,mode:u64):u64 {
 if(mode===0n)return mulDiv(x,y,d);
 if(mode===1n)return mulDivCeil(x,y,d);
 if(mode===2n)return mulDiv(x,y,1000000000000000000n);
 if(mode===3n)return mulDiv(x,y,10000n);
 return 1n+mulDivCeil(mulDiv(x,y,d),d,y);
}`;

describe("direct v3 financial arithmetic", () => {
  for (const flags of [
    finance,
    finance + compact,
    fusion,
    fusion + compact,
    dispatch,
    dispatch + compact,
    decode,
    decode + compact,
    reduce,
    reduce + compact,
    abi,
    abi + compact,
    fixed,
    fixed + compact,
    pool,
    pool + compact,
    div,
    div + compact,
    claim,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    guard,
    guard + compact,
    short,
    short + compact,
    blend,
    blend + compact,
    tight,
    tight + compact,
    tune,
    tune + compact,
    lite,
    lite + compact,
    fold,
    fold + compact,
    foldedSmall,
    foldedSmall + compact,
    entryProfile,
    entryProfile + compact,
    entrySmall,
    entrySmall + compact,
    scaleProfile,
    scaleProfile + compact,
    scaleSmall,
    scaleSmall + compact,
  ]) {
    it(
      "matches BigInt for high words, quotient correction, ties and ceiling carries " +
        (flags.includes("COMPACT") ? "after" : "before") +
        " register allocation" +
        (flags.startsWith(trim)
          ? " with trimming"
          : flags.startsWith(pack)
            ? " with packing"
            : flags.startsWith(settle)
              ? " with settlement"
              : flags.startsWith(ops)
                ? " with operations"
                : flags.startsWith(claim)
                  ? " with shared products"
                  : flags.startsWith(div)
                    ? " with paired division"
                    : flags.startsWith(pool)
                      ? " with pool division"
                      : flags.startsWith(fixed)
                        ? " with fixed-point specialization"
                        : flags.startsWith(abi)
                          ? " with packed ELF"
                          : flags.startsWith(reduce)
                            ? " with reduction"
                            : flags.startsWith(decode)
                              ? " with decode"
                              : flags.startsWith(dispatch)
                                ? " with dispatch"
                                : flags.startsWith(fusion)
                                  ? " with fusion"
                                  : ""),
      async () => {
        const d = await deploy(wide, flags);
        const { svm, payer } = d;
        const calc = (x: bigint, y: bigint, z: bigint, mode: bigint) =>
          send(svm, payer, [ix(d, "calc", { x: new BN(x.toString()), y: new BN(y.toString()), d: new BN(z.toString()), mode: new BN(mode.toString()) }, [])]);
        const scale = 10n ** 18n,
          base = 1n << 32n;
        const bounds = [0n, 1n, 2n, 3n, base - 1n, base, base + 1n, scale - 1n, scale, scale + 1n, 1n << 63n, max - 1n, max];
        const triples: bigint[][] = [
          [max, max, max],
          [max - 1n, max - 1n, max - 2n],
          [max, base + 1n, base],
          [max, max, 0n],
          [0n, 0n, 0n],
          [max - 1n, base - 1n, base - 1n],
        ];
        for (const x of bounds) for (const y of bounds) triples.push([x, y, bounds[triples.length % bounds.length]]);
        let seed = 52019n;
        const next = () => (seed = (seed * 6364136223846793005n + 1442695040888963407n) & max);
        for (let i = 0; i < 256; i++) {
          const x = next(),
            y = next(),
            high = (x * y) >> 64n;
          triples.push([x, y, [high, high + 1n, next(), next() >> 32n][i % 4]]);
        }
        for (const [x, y, z] of triples)
          for (const mode of [0n, 1n, 2n, 3n, 4n]) {
            const tx = await calc(x, y, z, mode);
            const divisor = mode === 2n ? scale : mode === 3n ? 10000n : z;
            if (!divisor) {
              expect(customError(tx)).toBe(5101);
              continue;
            }
            let value = (x * y + (mode === 1n ? divisor - 1n : 0n)) / divisor;
            if (mode === 4n && value <= max) {
              if (!y) {
                expect(customError(tx)).toBe(5101);
                continue;
              }
              value = 1n + (value * z + y - 1n) / y;
            }
            if (value > max) expect(customError(tx)).toBe(5100);
            else expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe(value);
          }
      },
      90000,
    );
  }
  it("isolates helper locals and joins mutable bounds from both branches", async () => {
    const d = await deploy(
      `import {type u64,mulDiv,require} from "typesol";
function adjust(x:u64,y:u64):u64{
 let factor=1n;
 if(y>0n){factor=y;}else{factor=2n;}
 return mulDiv(x,factor,10n);
}
export function run(x:u64,y:u64):u64{
 let factor=3n;
 if(y>5n){factor=x;}
 require(y<=10000n,"rate");
 const a=mulDiv(x,y,10000n);
 return factor+adjust(a,y);
}`,
      finance + compact,
    );
    const { svm, payer } = d;
    const run = (x: bigint, y: bigint) => send(svm, payer, [ix(d, "run", { x: new BN(x.toString()), y: new BN(y.toString()) }, [])]);
    for (const [x, y] of [
      [max, 0n],
      [max, 5n],
      [100n, 80n],
      [150n, 10000n],
      [max, 9999n],
      [max, 6n],
    ]) {
      const value = (y > 5n ? x : 3n) + (((x * y) / 10000n) * (y || 2n)) / 10n;
      const tx = await run(x, y);
      if (value > max) expect(customError(tx)).toBe(5100);
      else expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe(value);
    }
  });
  it.each([
    finance + compact,
    dispatch + compact,
    decode + compact,
    reduce + compact,
    abi + compact,
    fixed + compact,
    pool + compact,
    div + compact,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    guard,
    guard + compact,
    short,
    short + compact,
    blend,
    blend + compact,
    tight,
    tight + compact,
    tune,
    tune + compact,
    lite,
    lite + compact,
    fold,
    fold + compact,
    foldedSmall,
    foldedSmall + compact,
    entryProfile,
    entryProfile + compact,
    entrySmall,
    entrySmall + compact,
    scaleProfile,
    scaleProfile + compact,
    scaleSmall,
    scaleSmall + compact,
  ])("refreshes transfer accounts and amounts, profile %#", async (flags) => {
    const d = await deploy(
      cell +
        `
export function sendBoth(from:Mut<Signer>,left:Mut<AccountInfo>,right:Mut<AccountInfo>,book:Mut<Cell>,system:SystemProgram,n:u64):void{
 book.value+=1n;
 system.transfer(from,left,5n);
 system.transfer(from,right,n);
 if(n===7n){system.transfer(from,right,2n);}
 system.transfer(from,left,1n);
}`,
      flags,
    );
    const { svm, payer, set } = d;
    const from = await fundedSigner(svm),
      left = await fundedSigner(svm),
      right = await fundedSigner(svm),
      book = await key();
    set(book, Buffer.concat([bytes(0n), Buffer.alloc(17)]));
    const run = (n: bigint) =>
      send(svm, payer, [
        ix(d, "send_both", { n: new BN(n.toString()) }, [
          { address: from.address, signer: from, writable: true },
          { address: left.address, writable: true },
          { address: right.address, writable: true },
          { address: book, writable: true },
          { address: SYSTEM_PROGRAM },
        ]),
      ]);
    const balance = (a: Address) => acct(svm, a).lamports;
    const l = balance(left.address),
      r = balance(right.address);
    expectOk(await run(7n));
    expectOk(await run(3n));
    expect(await run(20000000000n)).toBeInstanceOf(FailedTransactionMetadata);
    expect(balance(left.address) - l).toBe(12n);
    expect(balance(right.address) - r).toBe(12n);
    expect(Buffer.from(acct(svm, book).data).readBigUInt64LE(8)).toBe(2n);
  });
  if (llvm)
    it("keeps the old fallback for dynamic denominators and unsupported helpers", async () => {
      await deploy(wide, flow, "fallback");
      await deploy(
        `import {type u64} from "typehelm";
function step(x:u64):u64{if(x>1n)return 1n;return x;}
export function calc(x:u64):u64{return step(x);}`,
        finance,
        "fallback",
      );
    });
});

describe("direct v3 register promotion and fused math", () => {
  it.each([
    fusion,
    fusion + compact,
    dispatch,
    dispatch + compact,
    decode,
    decode + compact,
    reduce,
    reduce + compact,
    abi,
    abi + compact,
    fixed,
    fixed + compact,
    pool,
    pool + compact,
    div,
    div + compact,
    claim,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    guard,
    guard + compact,
    short,
    short + compact,
    blend,
    blend + compact,
    tight,
    tight + compact,
    tune,
    tune + compact,
    lite,
    lite + compact,
    fold,
    fold + compact,
    foldedSmall,
    foldedSmall + compact,
    entryProfile,
    entryProfile + compact,
    entrySmall,
    entrySmall + compact,
    scaleProfile,
    scaleProfile + compact,
    scaleSmall,
    scaleSmall + compact,
  ])("keeps live locals across branches, squares, and ratios, profile %#", async (flags) => {
    const d = await deploy(
      `import { type u64, mulDiv, mulDivCeil } from "typesol";
export function calc(x:u64,y:u64,d:u64):u64 {
 let factor=y;
 if(x%2n===1n){factor=mulDiv(y,y,1000000000000000000n);}
 const price=mulDivCeil(x,97n,10000n);
 const fraction=mulDiv(price,factor,d);
 let adjustment=0n;
 if(x%2n===0n){adjustment=mulDivCeil(fraction,1n,4n);}
 return price+adjustment+fraction;
}`,
      flags,
    );
    const base = 10n ** 18n;
    for (const x of [0n, 1n, 2n, 123456789123n, max - 1n, max]) {
      for (const y of [1n, base - 1n, base, base + 7n, max]) {
        for (const den of [0n, 1n, (1n << 32n) + 1n, max]) {
          const tx = await send(d.svm, d.payer, [ix(d, "calc", { x: new BN(x.toString()), y: new BN(y.toString()), d: new BN(den.toString()) }, [])]);
          const factor = x % 2n === 1n ? (y * y) / base : y;
          if (factor > max || den === 0n) {
            expect(customError(tx)).toBe(factor > max ? 5100 : 5101);
            continue;
          }
          const price = (x * 97n + 9999n) / 10000n;
          const fraction = (price * factor) / den;
          const result = price + fraction + (x % 2n === 0n ? (fraction + 3n) / 4n : 0n);
          if (result > max) expect(customError(tx)).toBe(5100);
          else expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe(result);
        }
      }
    }
  });
  it.each([
    fusion + compact,
    dispatch + compact,
    decode + compact,
    reduce + compact,
    abi + compact,
    fixed + compact,
    pool + compact,
    div + compact,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    guard,
    guard + compact,
    short,
    short + compact,
    blend,
    blend + compact,
    tight,
    tight + compact,
    tune,
    tune + compact,
    lite,
    lite + compact,
    fold,
    fold + compact,
    foldedSmall,
    foldedSmall + compact,
    entryProfile,
    entryProfile + compact,
    entrySmall,
    entrySmall + compact,
    scaleProfile,
    scaleProfile + compact,
    scaleSmall,
    scaleSmall + compact,
  ])("validates every record when a fixed stride fails or an account repeats, profile %#", async (flags) => {
    const d = await deploy(
      `import {type Mut,type TokenAccount,type u64} from "typehelm";
export function total(a:Mut<TokenAccount>,b:Mut<TokenAccount>):u64{return a.amount+b.amount;}`,
      flags,
    );
    const a = await key(),
      b = await key();
    const put = (address: Address, owner: Address, len: number, tag = 2) => {
      const data = Buffer.alloc(len);
      data.writeBigUInt64LE(11n, 64);
      data[108] = 1;
      if (len > 165) data[165] = tag;
      d.set(address, data, owner);
    };
    const run = (second = b) =>
      send(d.svm, d.payer, [
        ix(d, "total", {}, [
          { address: a, writable: true },
          { address: second, writable: true },
        ]),
      ]);
    put(a, TOKEN_PROGRAM, 165);
    for (const owner of [TOKEN_PROGRAM, TOKEN_2022]) {
      put(b, owner, 165);
      expect(
        Buffer.from(
          expectOk(await run())
            .returnData()
            .data(),
        ).readBigUInt64LE(),
      ).toBe(22n);
      put(b, owner, 164);
      expect(customError(await run())).toBe(3003);
    }
    put(b, TOKEN_PROGRAM, 180);
    expect(customError(await run())).toBe(3003);
    put(b, TOKEN_2022, 180);
    expectOk(await run());
    put(b, TOKEN_2022, 180, 1);
    expect(customError(await run())).toBe(3003);
    expect(customError(await run(a))).toBe(2040);
    put(b, d.programId, 164);
    expect(customError(await run())).toBe(3007);
    const readonly = ix(d, "total", {}, [{ address: a, writable: true }, { address: b }]);
    expect(customError(await send(d.svm, d.payer, [readonly]))).toBe(2000);
    put(a, d.programId, 165);
    expect(customError(await run())).toBe(3007);
  });
});
describe("packed token validation", () => {
  it.each([
    [pack, false],
    [pack, true],
    [trim, false],
    [trim, true],
    [guard, false],
    [guard, true],
    [short, false],
    [short, true],
    [blend, false],
    [blend, true],
    [tight, false],
    [tight, true],
    [tune, false],
    [tune, true],
    [lite, false],
    [lite, true],
    [fold, false],
    [fold, true],
    [foldedSmall, false],
    [foldedSmall, true],
    [entryProfile, false],
    [entryProfile, true],
    [entrySmall, false],
    [entrySmall, true],
    [scaleProfile, false],
    [scaleProfile, true],
    [scaleSmall, false],
    [scaleSmall, true],
  ] as const)("resumes at the correct token on the general walk, profile %#", async (profile, legacy) => {
    const d = await deploy(
      `import {type AccountInfo,type Mut,type TokenAccount,type u64} from "typehelm";
export function total(header:AccountInfo,a:Mut<TokenAccount>,b:Mut<TokenAccount>):u64{return a.amount+b.amount;}`,
      profile + compact,
      "direct",
      legacy,
    );
    const header = await key(),
      a = await key(),
      b = await key();
    d.set(header, Buffer.alloc(8));
    const put = (address: Address, owner: Address, len: number, tag = 2) => {
      const data = Buffer.alloc(len);
      data.writeBigUInt64LE(address === a ? 11n : 13n, 64);
      data[108] = 1;
      if (len > 165) data[165] = tag;
      d.set(address, data, owner);
    };
    const run = (writable = true, second = b) =>
      send(d.svm, d.payer, [ix(d, "total", {}, [{ address: header }, { address: a, writable: true }, { address: second, writable }])]);
    for (const len of [165, 180]) {
      put(a, TOKEN_2022, len);
      put(b, TOKEN_PROGRAM, 165);
      expect(
        Buffer.from(
          expectOk(await run())
            .returnData()
            .data(),
        ).readBigUInt64LE(),
      ).toBe(24n);
      put(b, TOKEN_2022, len);
      expectOk(await run());
      expect(customError(await run(true, a))).toBe(2040);
      put(b, d.programId, 164);
      expect(customError(await run(false))).toBe(2000);
      expect(customError(await run())).toBe(3007);
      put(b, TOKEN_PROGRAM, 180);
      expect(customError(await run())).toBe(3003);
      put(a, TOKEN_2022, 180, 1);
      expect(customError(await run(false))).toBe(3003);
    }
  });
});
describe("bounded v3 dispatch", () => {
  it.each([
    dispatch,
    dispatch + compact,
    decode,
    decode + compact,
    reduce,
    reduce + compact,
    abi,
    abi + compact,
    fixed,
    fixed + compact,
    pool,
    pool + compact,
    div,
    div + compact,
    claim,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    guard,
    guard + compact,
    short,
    short + compact,
    blend,
    blend + compact,
    tight,
    tight + compact,
    tune,
    tune + compact,
    lite,
    lite + compact,
    fold,
    fold + compact,
    foldedSmall,
    foldedSmall + compact,
    entryProfile,
    entryProfile + compact,
    entrySmall,
    entrySmall + compact,
    scaleProfile,
    scaleProfile + compact,
    scaleSmall,
    scaleSmall + compact,
  ])("preserves first-match order, joins and exact division, profile %#", async (flags) => {
    const d = await deploy(
      `import {type u64,require,mulDiv} from "typesol";
export function calc(op:u64,x:u64,y:u64):u64{
 require(op>0n && op<=9n,"op");
 require(x<=1000000000000000000n && y<=1000000000000000000n,"scale");
 let z=0n;
 if(op===7n){return mulDiv(x,x,1000000000000000000n);}
 else if(op===1n){z=mulDiv(x,y,1000000000000000000n);}
 else if(op===2n){z=x/4294967296n;}
 else if(op<=4n){z=op+x;}
 else if(op===5n){z=x/1n;}
 else if(op===6n){z=y;}
 else if(op===8n){z=18446744073709551615n;}
 else{z=x/8n;}
 return z+1n;
}`,
      flags,
    );
    const scale = 10n ** 18n;
    for (const x of [0n, 1n, 4294967295n, 4294967296n, scale - 1n, scale, scale + 1n]) {
      for (const y of [0n, scale - 1n, scale]) {
        for (let op = 0; op <= 10; op++) {
          const tx = await send(d.svm, d.payer, [ix(d, "calc", { op: new BN(op), x: new BN(x.toString()), y: new BN(y.toString()) }, [])]);
          if (op === 0 || op > 9) expect(customError(tx)).toBe(6000);
          else if (x > scale) expect(customError(tx)).toBe(6001);
          else if (op === 8) expect(customError(tx)).toBe(5100);
          else {
            const value = [0n, (x * y) / scale, x >> 32n, x + 3n, x + 4n, x, y, (x * x) / scale, 0n, x / 8n][op];
            expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe(value + (op === 7 ? 0n : 1n));
          }
        }
      }
    }
  });
  it("reloads the length for extra accounts and oversized state", async () => {
    const d = await deploy(
      cell +
        `
export function read(state:Mut<Cell>):u64{return state.value;}`,
      dispatch,
    );
    const address = await key();
    const run = (metas: Meta[]) => send(d.svm, d.payer, [ix(d, "read", {}, metas)]);
    const one = [{ address, writable: true }];
    expect(customError(await run([]))).toBe(3005);
    for (const size of [16, 24, 15]) {
      d.set(address, Buffer.concat([bytes(7n), Buffer.alloc(8)]).subarray(0, size));
      for (const metas of [one, [...one, { address: SYSTEM_PROGRAM }]]) {
        const tx = await run(metas);
        if (size === 15) expect(customError(tx)).toBe(3003);
        else expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe(7n);
      }
    }
  });
  it("returns the last transfer status and rolls back an earlier transfer on failure", async () => {
    const d = await deploy(
      cell +
        `
export function twice(from:Mut<Signer>,to:Mut<AccountInfo>,system:SystemProgram,n:u64):void{
 system.transfer(from,to,2n);
 system.transfer(from,to,n);
}`,
      dispatch + compact,
    );
    const from = await fundedSigner(d.svm),
      to = await fundedSigner(d.svm);
    const run = (n: bigint) =>
      send(d.svm, d.payer, [
        ix(d, "twice", { n: new BN(n.toString()) }, [
          { address: from.address, signer: from, writable: true },
          { address: to.address, writable: true },
          { address: SYSTEM_PROGRAM },
        ]),
      ]);
    const balance = () => acct(d.svm, to.address).lamports;
    const before = balance();
    expectOk(await run(9n));
    expect(balance() - before).toBe(11n);
    expect(await run(20000000000n)).toBeInstanceOf(FailedTransactionMetadata);
    expect(balance() - before).toBe(11n);
  });
});
describe.each([
  decode,
  reduce,
  abi,
  fixed,
  pool,
  div,
  claim,
  ops,
  settle,
  pack,
  trim,
  guard,
  signerFirst,
  short,
  blend,
  tight,
  tune,
  lite,
  fold,
  foldedSmall,
  entryProfile,
  entrySmall,
])("direct loader inputs, profile %#", (profile) => {
  it.each([false, true])("keeps error precedence and checks extra records, simulated zero r2 %s", async (legacy) => {
    const d = await deploy(payment + "\nconst MAX_ACCOUNTS=32n;\n", profile, "direct", legacy);
    const { svm, payer } = d;
    const from = await fundedSigner(svm),
      to = await fundedSigner(svm),
      state = await key();
    const sender = { address: from.address, signer: from, writable: true };
    const keys = [sender, { address: to.address, writable: true }, { address: state, writable: true }, { address: SYSTEM_PROGRAM }];
    const unsigned = [{ address: from.address, writable: true }, ...keys.slice(1)];
    const valid = ix(d, "pay", { n: new BN(7) }, keys);
    const data = Uint8Array.from(valid.data!);
    const wrong = data.slice();
    wrong[0] ^= 1;
    const run = (metas: Meta[], bytes = data) => send(svm, payer, [{ ...ix(d, "pay", { n: new BN(7) }, metas), data: bytes }]);
    d.set(state, bytes(5n));
    const priority = profile.startsWith(signerFirst);
    expect(customError(await run(unsigned, data.slice(0, 0)))).toBe(priority ? 3010 : 100);
    expect(customError(await run(unsigned, wrong))).toBe(priority ? 3010 : 101);
    expect(customError(await run(keys, wrong))).toBe(101);
    expect(customError(await run([...unsigned, keys[3]], wrong))).toBe(101);
    expect(customError(await run(unsigned.slice(0, 2)))).toBe(3005);
    expect(customError(await run(unsigned, data.slice(0, -1)))).toBe(3010);
    expect(customError(await run(keys, data.slice(0, -1)))).toBe(102);
    expect(customError(await run([...unsigned, ...Array(29).fill(keys[3])], wrong))).toBe(5113);
    expectOk(await run(keys));
    expectOk(await run([...keys, keys[3]]));
    expect(Buffer.from(acct(svm, state).data).readBigUInt64LE(8)).toBe(21n);
  });
  it.each([false, true])("writes only the selected outputs and keeps checked arithmetic, simulated zero r2 %s", async (legacy) => {
    const d = await deploy(
      cell +
        `
export function calc(s:Mut<Cell>,op:u64,x:u64):void{
 require(op<=6n,"op");
 let result=0n;
 if(op===3n){result=x+7n;}
 else if(op===0n){result=x*1n;}
 else if(op===1n){result=(x+1n)*0n;}
 else if(op===2n){result=op;}
 else if(op===4n){result=x-0n;}
 else if(op===5n){result=x%8n;}
 else{result=op+x;}
 s.value=result;
}`,
      profile,
      "direct",
      legacy,
    );
    const state = await key();
    for (const n of [0n, 1n, max - 7n, max - 6n, max]) {
      for (let op = 0; op <= 7; op++) {
        d.set(state, bytes(42n));
        const tx = await send(d.svm, d.payer, [ix(d, "calc", { op: new BN(op), x: new BN(n.toString()) }, [{ address: state, writable: true }])]);
        const v = [n, 0n, 2n, n + 7n, n, n % 8n, n + 6n][op];
        const err = op > 6 ? 6000 : v > max || (op === 1 && n === max) ? 5100 : 0;
        if (err) expect(customError(tx)).toBe(err);
        else expectOk(tx);
        expect(Buffer.from(acct(d.svm, state).data).readBigUInt64LE(8)).toBe(err ? 42n : v);
      }
    }
  });
});

describe("reduced v3 code", () => {
  it.each([
    reduce,
    reduce + compact,
    abi,
    abi + compact,
    fixed,
    fixed + compact,
    pool,
    pool + compact,
    div,
    div + compact,
    claim,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    guard,
    guard + compact,
    short,
    short + compact,
    blend,
    blend + compact,
    tight,
    tight + compact,
    tune,
    tune + compact,
    lite,
    lite + compact,
    fold,
    fold + compact,
    foldedSmall,
    foldedSmall + compact,
    entryProfile,
    entryProfile + compact,
    entrySmall,
    entrySmall + compact,
    scaleProfile,
    scaleProfile + compact,
    scaleSmall,
    scaleSmall + compact,
  ])("rounds bounded rates and preserves the wide floor path, profile %#", async (flags) => {
    const d = await deploy(
      `import { type u64, require, mulDiv, mulDivCeil } from "typesol";
export function calc(x:u64,y:u64,mode:u64):u64 {
 if(mode===0n)return mulDiv(x,y,1000000000n);
 require(y<=1000000000n,"rate");
 if(mode===1n)return mulDivCeil(x,y,1000000000n);
 require(x<=1000000000n,"amount");
 return mulDivCeil(x,y,1000000000n);
}`,
      flags,
    );
    const scale = 1000000000n;
    for (const x of [0n, 1n, scale - 1n, scale, max])
      for (const y of [0n, 1n, scale - 1n, scale, max])
        for (const mode of [0, 1, 2]) {
          const tx = await send(d.svm, d.payer, [ix(d, "calc", { x: new BN(x.toString()), y: new BN(y.toString()), mode: new BN(mode) }, [])]);
          const value = (x * y + (mode ? scale - 1n : 0n)) / scale;
          if (mode && y > scale) expect(customError(tx)).toBe(6000);
          else if (mode === 2 && x > scale) expect(customError(tx)).toBe(6001);
          else if (value > max) expect(customError(tx)).toBe(5100);
          else expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe(value);
        }
  });
  it("preserves the account names in shared alias diagnostics", async () => {
    const d = await deploy(
      cell +
        `
export function move(aa:Mut<Cell>,bb:Mut<Cell>,cc:Mut<Cell>):void{ aa.value=bb.value+cc.value; }`,
      reduce,
    );
    const a = await key(),
      b = await key();
    d.set(a, bytes(1n));
    d.set(b, bytes(2n));
    for (const [addresses, names] of [
      [[a, a, b], "aa and bb"],
      [[a, b, a], "aa and cc"],
      [[a, b, b], "bb and cc"],
    ] as const) {
      const tx = await send(d.svm, d.payer, [
        ix(
          d,
          "move",
          {},
          addresses.map((address) => ({ address, writable: true })),
        ),
      ]);
      expect(customError(tx)).toBe(2040);
      expect((tx as FailedTransactionMetadata).meta().logs().join("\n")).toContain(names + " must be different accounts");
    }
  });
});

describe("untagged v3 ABI", () => {
  const calc =
    cell +
    `
export function add(s:Mut<Cell>,n:u64):void {s.value+=n;}
`;
  it.each([
    raw,
    raw + compact,
    raw + "const SBPF_V3_FIXED=true;",
    div + "const SBPF_V3_RAW=true;",
    claim + "const SBPF_V3_RAW=true;",
    ops + "const SBPF_V3_RAW=true;",
    settle + "const SBPF_V3_RAW=true;",
    settle + compact + "const SBPF_V3_RAW=true;",
    pack + "const SBPF_V3_RAW=true;",
    pack + compact + "const SBPF_V3_RAW=true;",
    trim + "const SBPF_V3_RAW=true;",
    trim + compact + "const SBPF_V3_RAW=true;",
    small + compact + "const SBPF_V3_RAW=true;",
    blend + "const SBPF_V3_RAW=true;",
    blend + compact + "const SBPF_V3_RAW=true;",
    tight + compact + "const SBPF_V3_RAW=true;",
    tune + compact + "const SBPF_V3_RAW=true;",
    lite + compact + "const SBPF_V3_RAW=true;",
    fold + compact + "const SBPF_V3_RAW=true;",
    foldedSmall + compact + "const SBPF_V3_RAW=true;",
    entryProfile + compact + "const SBPF_V3_RAW=true;",
    entrySmall + compact + "const SBPF_V3_RAW=true;",
  ])("uses exact input and state sizes and validates the owner, profile %#", async (flags) => {
    const d = await deploy(calc, flags);
    expect(d.idl.instructions[0].discriminator).toEqual([]);
    expect(d.idl.accounts![0].discriminator).toEqual([]);
    const state = await key();
    const input = ix(d, "add", { n: new BN(9) }, [{ address: state, writable: true }]);
    const data = Buffer.alloc(8);
    data.writeBigUInt64LE(9n);
    expect(Buffer.from(input.data!)).toEqual(data);
    const run = (buf = data) => send(d.svm, d.payer, [{ ...input, data: Uint8Array.from(buf) }]);
    const current = () => Buffer.from(acct(d.svm, state).data).readBigUInt64LE();
    d.set(state, bytes(7n).subarray(8));
    expectOk(await run());
    expect(current()).toBe(16n);
    for (const len of [0, 7, 9, 16]) expect(customError(await run(Buffer.alloc(len)))).toBe(102);
    expect(customError(await send(d.svm, d.payer, [ix(d, "add", { n: new BN(1) }, [{ address: state }])]))).toBe(2000);
    expect(customError(await send(d.svm, d.payer, [ix(d, "add", { n: new BN(1) }, [{ address: state, writable: true }, { address: state }])]))).toBe(3005);
    expect(current()).toBe(16n);
    for (const len of [7, 9, 16]) {
      d.set(state, Buffer.alloc(len));
      expect(customError(await run())).toBe(3003);
    }
    d.set(state, Buffer.alloc(8), SYSTEM_PROGRAM);
    expect(customError(await run())).toBe(3007);
    d.set(state, bytes(max).subarray(8));
    expect(customError(await run())).toBe(5100);
    expect(current()).toBe(max);
  });
  it.each(
    [pack, trim, small, guard, short, blend, tight, tune, lite, fold, foldedSmall, entryProfile, entrySmall, scaleProfile, scaleSmall].flatMap((profile) =>
      ["", "3n", "4n", "1n", "14n", "10n", "99n"].map((hint) => ({ profile, hint })),
    ),
  )("keeps both guards and checked deductions with selector hint $hint, case %#", async ({ profile, hint }) => {
    const source =
      cell +
      `
export function quote(s:Mut<Cell>,op:u64,x:u64,y:u64):void {
  require(op>=1n,"lower bound");
  require(op<=14n,"upper bound");
  let result = 0n;
  if(op===1n)result=1n;
  else if(op===2n)result=2n;
  else if(op<=4n)result=op+10n;
  ${[5, 6, 7, 8, 9, 10, 11, 12, 13].map((n) => "else if(op===" + n + "n)result=" + (n === 10 ? "x-y" : n + "n") + ";").join("\n")}
  else result=14n;
  s.value=result;
}`;
    const d = await deploy(source, profile + compact + "const SBPF_V3_RAW=true;" + (hint ? "const SBPF_V3_HOT=" + hint + ";" : ""));
    const state = await key();
    d.set(state, Buffer.alloc(8));
    const run = (op: bigint, x = max) =>
      send(d.svm, d.payer, [ix(d, "quote", { op: new BN(op.toString()), x: new BN(x.toString()), y: new BN(1) }, [{ address: state, writable: true }])]);
    const read = () => Buffer.from(acct(d.svm, state).data).readBigUInt64LE();
    for (let op = 1n; op <= 14n; op++) {
      expectOk(await run(op));
      expect(read()).toBe(op === 10n ? max - 1n : op === 3n || op === 4n ? op + 10n : op);
    }
    expect(customError(await run(0n))).toBe(6000);
    expect(customError(await run(15n))).toBe(6001);
    expect(customError(await run(max))).toBe(6001);
    expect(customError(await run(10n, 0n))).toBe(5100);
    expect(read()).toBe(14n);
  });
  it("does not silently build a tagged binary for an unsupported raw program", async () => {
    await expect(deploy(payment, raw)).rejects.toThrow(/SBPF_V3_RAW/);
    await expect(deploy(calc, flow + "const SBPF_V3_RAW=true;")).rejects.toThrow(/SBPF_V3_RAW/);
  });
});

describe("specialized v3 ratios", () => {
  const prelude = 'import {type u64,mulDiv,mulDivCeil,require} from "typesol";\n';
  const val = (x: bigint) => new BN(x.toString());
  const run = async (d: Awaited<ReturnType<typeof deploy>>, x: bigint, y: bigint, z: bigint) => {
    const tx = await send(d.svm, d.payer, [ix(d, "calc", { x: val(x), y: val(y), z: val(z) }, [])]);
    return tx instanceof FailedTransactionMetadata ? customError(tx) : Buffer.from(tx.returnData().data()).readBigUInt64LE();
  };
  it.each([scaleProfile, scaleSmall, scaleProfile + compact, scaleSmall + compact])(
    "preserves the low product in both normalized calls and the fully redeemed case, profile %#",
    async (flags) => {
      const d = await deploy(
        prelude +
          `
export function calc(x:u64,y:u64,z:u64):u64{
  require(z>0n,"supply");
  require(x<=z,"amount");
  const c=7543548082046245485n;
  require(c<=z,"redeemed");
  let a=0n;
  let b=0n;
  a=mulDiv(x,y,z);
  b=mulDiv(x,(z-c),z);
  return a+b;
}`,
        flags,
      );
      const x = 4049233814930808988n,
        y = 4701287624253007642n,
        c = 7543548082046245485n;
      for (const z of [8190417969499799867n, c, 1n << 63n, max]) {
        expect(await run(d, x, y, z)).toBe((x * y) / z + (x * (z - c)) / z);
      }
    },
  );
  it.each([trim, trim + compact, small, small + compact])("retains division errors before unrelated guards, profile %#", async (flags) => {
    const d = await deploy(
      prelude +
        `
export function calc(x:u64,y:u64,z:u64):u64{
  require(x<=z,"share");
  const q=mulDiv(x,y,z);
  require(y>=x,"minimum");
  require(q>=x,"output");
  return q;
}`,
      flags,
    );
    expect(await run(d, 0n, 0n, 0n)).toBe(5101);
    expect(await run(d, 3n, 1n, 2n)).toBe(6000);
    expect(await run(d, 2n, 1n, 2n)).toBe(6001);
    expect(await run(d, 1n, 1n, 2n)).toBe(6002);
    expect(await run(d, max, max, max)).toBe(max);
  });
  it.each([trim, small])("keeps overflow ahead of a failing guard without a share bound, profile %#", async (flags) => {
    const d = await deploy(
      prelude +
        `
export function calc(x:u64,y:u64,z:u64):u64{
  require(x>0n,"positive");
  const q=mulDiv(x,y,z);
  require(x<=z,"limit");
  return q;
}`,
      flags,
    );
    expect(await run(d, max, max, 1n)).toBe(5100);
    expect(await run(d, 1n, max, 0n)).toBe(5101);
    expect(await run(d, 2n, 1n, 1n)).toBe(6001);
  });
  it.each([ops, ops + compact, settle, settle + compact, pack, pack + compact, trim, trim + compact])(
    "preserves aliases across destructive updates and branch joins, profile %#",
    async (flags) => {
      const d = await deploy(
        prelude +
          `
export function calc(x:u64,y:u64,z:u64):u64{
  let amount=x;
  const original=amount;
  if(y>amount){amount=y;}
  if(z<amount){amount=amount-z;}
  if(original>amount){return original-amount;}
  return amount-original;
}`,
        flags,
      );
      for (const x of [0n, 1n, 1n << 63n, max])
        for (const y of [0n, x, max])
          for (const z of [0n, x, y, max]) {
            const top = y > x ? y : x;
            const v = z < top ? top - z : top;
            expect(await run(d, x, y, z)).toBe(x > v ? x - v : v - x);
          }
    },
  );
  it.each([ops, ops + compact, settle, settle + compact, pack, pack + compact, trim, trim + compact])(
    "distinguishes saturation, wrapping and checked subtraction, profile %#",
    async (flags) => {
      for (const overflow of ["18446744073709551615n", "x-(18446744073709551615n-y)-1n", "x-(18446744073709551615n-y)-2n"]) {
        const d = await deploy(
          prelude +
            `
export function calc(x:u64,y:u64,z:u64):u64{
 let out=0n;
 if(x>(18446744073709551615n-y)){out=${overflow};}else{out=x+y;}
 if(out>z){out=z;}
 return out;
}`,
          flags,
        );
        for (const x of [0n, 1n, max / 2n, max - 1n, max])
          for (const y of [0n, 1n, max - x, max])
            for (const z of [3n, max]) {
              const sum = x + y;
              const value = sum <= max ? sum : overflow.startsWith("184") ? max : sum - max - (overflow.endsWith("1n") ? 1n : 2n);
              expect(await run(d, x, y, z)).toBe(value < 0n ? 5100 : value > z ? z : value);
            }
      }
    },
  );
  it.each([claim, claim + compact, ops, ops + compact, settle, settle + compact, pack, pack + compact, trim, trim + compact])(
    "tracks cross-product carry with and without a paired claim, profile %#",
    async (flags) => {
      for (const usePair of [false, true]) {
        const branch = usePair
          ? `
 if(x<=z && z>0n){
  let a=0n;
  let b=0n;
  a=mulDiv(x,y,z);
  b=mulDiv(x,(z-x),z);
  return a+b;
 }`
          : "";
        const d = await deploy(
          prelude +
            `
export function calc(x:u64,y:u64,z:u64):u64{
 ${branch}
 if(x>y)return mulDivCeil(x,y,z);
 return mulDiv(x,y,z);
}`,
          flags,
        );
        const word = 1n << 32n;
        for (const x of [word - 1n, word + 1n, max - word, max - 1n, max])
          for (const y of [word + 1n, 1n << 63n, max - word, max - 1n, max])
            for (const z of [0n, 1n, word - 1n, word, 1n << 42n, 1n << 63n, max - word, max - 1n, max]) {
              const pair = usePair && x <= z;
              const q = z ? (pair ? (x * y) / z + (x * (z - x)) / z : (x * y + (x > y ? z - 1n : 0n)) / z) : 0n;
              expect(await run(d, x, y, z)).toBe(!z ? 5101 : q > max ? 5100 : q);
            }
      }
    },
  );
  it.each([
    div,
    div + compact,
    claim,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    scaleProfile,
    scaleSmall,
    scaleSmall + compact,
  ])("shares the divisor across receipt amounts at limb boundaries, profile %#", async (flags) => {
    const d = await deploy(
      prelude +
        `
export function calc(x:u64,y:u64,z:u64):u64{
 require(z>0n,"denominator");
 require(x<=z,"amount");
 let p=0n;
 let q=0n;
 p=mulDiv(x,y,z);
 q=mulDiv(x,(z-x),z);
 return p+q;
}`,
      flags,
    );
    for (const shift of [0n, 21n, 32n, 42n, 63n, 64n]) {
      const w = 1n << shift;
      for (const z of [w - 1n, w, w + 1n].filter((n) => n <= max))
        for (const x of new Set([0n, z / 2n, z ? z - 1n : 0n, z, max]))
          for (const y of new Set([0n, 1n, z / 2n, z, max])) expect(await run(d, x, y, z)).toBe(!z ? 6000 : x > z ? 6001 : (x * y) / z + (x * (z - x)) / z);
    }
  });
  it.each([div, div + compact, claim, claim + compact, ops, ops + compact, settle, settle + compact, pack, pack + compact, trim, trim + compact])(
    "checks the selected share before reusing a deposit remainder, profile %#",
    async (flags) => {
      const d = await deploy(
        prelude +
          `
export function calc(x:u64,y:u64,z:u64):u64{
 let k=1n;
 if(z>0n){k=mulDiv(x,y,z);}
 if(k>y){k=y;}
 require(k>0n,"zero");
 require(y>0n,"supply");
 return mulDivCeil(k,z,y);
}`,
        flags,
      );
      for (const x of [0n, 1n, 7n, 1n << 42n, max - 1n, max])
        for (const y of [0n, 1n, 3n, 1n << 32n, max])
          for (const z of [0n, 1n, 5n, 1n << 42n, max - 1n, max]) {
            const k = z ? (x * y) / z : 1n;
            const q = k > y ? y : k;
            expect(await run(d, x, y, z)).toBe(k > max ? 5100 : !q ? 6000 : (q * z + y - 1n) / y);
          }
    },
  );
  it.each([div, div + compact, claim, claim + compact, ops, ops + compact, settle, settle + compact, pack, pack + compact, trim, trim + compact])(
    "keeps selector errors distinct at both ends of a dispatch tree, profile %#",
    async (flags) => {
      const d = await deploy(
        prelude +
          `
export function calc(x:u64,y:u64,z:u64):u64{
 require(x>=1n,"low");
 require(x<=6n,"high");
 let k=0n;
 if(x===1n)k=9n;
 else if(x===2n)k=8n;
 else if(x===3n)k=7n;
 else if(x===4n)k=6n;
 else if(x===5n)k=5n;
 else k=4n;
 return k;
}`,
        flags,
      );
      for (const x of [0n, 1n, 2n, 3n, 4n, 5n, 6n, 7n, max]) expect(await run(d, x, 0n, 0n)).toBe(!x ? 6000 : x > 6n ? 6001 : 10n - x);
    },
  );
  it.each([
    fixed,
    fixed + compact,
    pool,
    pool + compact,
    div,
    div + compact,
    claim,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    guard,
    guard + compact,
    short,
    short + compact,
    blend,
    blend + compact,
    tight,
    tight + compact,
    tune,
    tune + compact,
    lite,
    lite + compact,
    fold,
    fold + compact,
    foldedSmall,
    foldedSmall + compact,
    entryProfile,
    entryProfile + compact,
    entrySmall,
    entrySmall + compact,
    scaleProfile,
    scaleProfile + compact,
    scaleSmall,
    scaleSmall + compact,
  ])("matches full-width receipt and remaining-share quotients, profile %#", async (flags) => {
    const d = await deploy(
      prelude +
        `
export function calc(x:u64,y:u64,z:u64):u64{
 require(z>0n,"denominator");
 require(x<=z,"amount");
 if(y<=z)return mulDiv(x,(z-y),z);
 return mulDiv(x,y,z);
}`,
      flags,
    );
    const word = 1n << 32n;
    for (const z of [0n, 1n, 2n, word - 1n, word, word + 1n, (1n << 63n) - 1n, 1n << 63n, max - 1n, max]) {
      for (const x of new Set([0n, z / 2n, z ? z - 1n : 0n, z, max]))
        for (const y of new Set([0n, 1n, z / 2n, z, word, max])) {
          expect(await run(d, x, y, z)).toBe(!z ? 6000 : x > z ? 6001 : (x * (y <= z ? z - y : y)) / z);
        }
    }
  });
  it.each([
    pool,
    pool + compact,
    div,
    div + compact,
    claim,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    guard,
    guard + compact,
    short,
    short + compact,
    blend,
    blend + compact,
    tight,
    tight + compact,
    tune,
    tune + compact,
    lite,
    lite + compact,
    fold,
    fold + compact,
    foldedSmall,
    foldedSmall + compact,
    entryProfile,
    entryProfile + compact,
    entrySmall,
    entrySmall + compact,
    scaleProfile,
    scaleProfile + compact,
    scaleSmall,
    scaleSmall + compact,
  ])("uses a positive share to prove supply and keeps the proof local, profile %#", async (flags) => {
    const d = await deploy(
      prelude +
        `
export function calc(x:u64,y:u64,z:u64):u64 {
  if(x>0n && x<=z) return mulDiv(x,y,z);
  if(x===0n) return mulDiv(x,y,z);
  return mulDivCeil(x,y,z);
}`,
      flags,
    );
    const word = 1n << 32n;
    for (const x of [0n, 1n, word - 1n, word, word + 1n, max - 1n, max])
      for (const y of [0n, 1n, word, max])
        for (const z of [0n, 1n, word - 1n, word, word + 1n, max - 1n, max]) {
          const q = z ? (x * y + (x > z ? z - 1n : 0n)) / z : 0n;
          expect(await run(d, x, y, z)).toBe(!z ? 5101 : q > max ? 5100 : q);
        }
  });
  it.each([
    pool,
    pool + compact,
    div,
    div + compact,
    claim,
    claim + compact,
    ops,
    ops + compact,
    settle,
    settle + compact,
    pack,
    pack + compact,
    trim,
    trim + compact,
    guard,
    guard + compact,
    short,
    short + compact,
    blend,
    blend + compact,
    tight,
    tight + compact,
    tune,
    tune + compact,
    lite,
    lite + compact,
    fold,
    fold + compact,
    foldedSmall,
    foldedSmall + compact,
    entryProfile,
    entryProfile + compact,
    entrySmall,
    entrySmall + compact,
    scaleProfile,
    scaleProfile + compact,
    scaleSmall,
    scaleSmall + compact,
  ])("preserves ceiling overflow and zero errors outside a positive branch, profile %#", async (flags) => {
    const d = await deploy(
      prelude +
        `
export function calc(x:u64,y:u64,z:u64):u64 {
  if(z>0n)return mulDivCeil(x,y,z);
  return mulDiv(x,y,z);
}`,
      flags,
    );
    expect(await run(d, max, max, max)).toBe(max);
    expect(await run(d, max, max, max - 1n)).toBe(5100);
    expect(await run(d, max, 1n, 0n)).toBe(5101);
    expect(await run(d, 1n, max - 1n, max)).toBe(1n);
  });
  it("keeps checks after a branch, a mutable assignment and an unproven divisor", async () => {
    const d = await deploy(
      prelude +
        `
export function calc(x:u64,y:u64,z:u64):u64{
 let part=x;
 if(x>z){part=0n;}
 if(part<=z)part=x;
 if(y===1n)return z-x;
 if(y===2n)return mulDiv(x,x,z);
 if(y===3n)return mulDiv(part,x,z);
 return mulDiv(x,y,z);
}`,
      fixed,
    );
    for (const y of [1n, 2n, 3n]) expect(await run(d, max, y, 1n)).toBe(5100);
    expect(await run(d, 0n, 4n, 0n)).toBe(5101);
  });
  it("preserves the low exponent bits and every fixed-point floor", async () => {
    const scale = 1000000000000000000n;
    const round = `if(k%2n===1n){p=mulDiv(p,b,1000000000000000000n);}
 k=k/2n;
 if(k>0n){b=mulDiv(b,b,1000000000000000000n);}`;
    const source =
      prelude +
      `
function raise(a:u64,n:u64):u64{
 let p:u64=1000000000000000000n;
 let b:u64=a;
 let k:u64=n;
 ${round.repeat(8)}
 return p;
}
export function calc(x:u64,y:u64,z:u64):u64{
 require(x<=1000000000000000000n,"scale");
 require(z<=1000000000n,"multiplier");
 const v=raise(x,y);
 if(z===0n)return v;
 if(z===1n)return mulDiv(v,z,1000000000000000000n);
 return mulDiv(z,v,1000000000000000000n);
}`;
    const d = await deploy(source, fixed);
    for (const x of [0n, 1n, scale / 3n, scale - 1n, scale])
      for (const y of [0n, 1n, 2n, 3n, 64n, 127n, 255n, 256n, 257n, max])
        for (const z of [0n, 1n, 1000000000n]) {
          let p = scale,
            b = x;
          for (let k = y & 255n; k; k >>= 1n) {
            if (k & 1n) p = (p * b) / scale;
            b = (b * b) / scale;
          }
          expect(await run(d, x, y, z)).toBe(z ? (p * z) / scale : p);
        }
    const changed = await deploy(source.replace("p=mulDiv(", "p=mulDivCeil(").replace("p=mulDiv(p,b", "p=mulDivCeil(p,b"), fixed);
    const a = scale - 1n;
    expect(await run(changed, a, 3n, 0n)).toBe((a * ((a * a) / scale) + scale - 1n) / scale);
  });
  it("encodes unsigned and sign-extended literals exactly", async () => {
    const d = await deploy(
      prelude +
        `export function calc(x:u64,y:u64,z:u64):u64 {
 if(x===0n)return 2147483648n;
 if(x===1n)return 4294967295n;
 if(x===2n)return 18446744071562067968n;
 if(x===3n)return 18446744073709551615n;
 return 4294967296n;
}`,
      fixed,
    );
    for (const [i, value] of [1n << 31n, 4294967295n, max - 2147483647n, max, 1n << 32n].entries()) expect(await run(d, BigInt(i), 0n, 0n)).toBe(value);
  });
});
