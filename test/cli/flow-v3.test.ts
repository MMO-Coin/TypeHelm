import { BorshCoder, type Idl } from "@anchor-lang/core";
import { type Address, generateKeyPairSigner, getAddressEncoder, lamports } from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { build } from "../../src/compiler/index.js";
import { acct, BN, customError, expectOk, fundedSigner, ix, type Meta, pda, send, SYSTEM_PROGRAM, TOKEN_2022, TOKEN_PROGRAM } from "../harness.js";

const llvm = process.env.TYPEHELM_V3_LLVM ?? process.env.TYPESOL_V3_LLVM;
const flow = "\nconst SBPF_V3_DIRECT=true;\nconst SBPF_V3_FLOW=true;\n";
const compact = "\nconst SBPF_V3_NATIVE=true;\nconst COMPACT_ERRORS=true;\n";
const max = (1n << 64n) - 1n;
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

async function deploy(source: string, flags = flow, expected = "direct") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "typehelm-flow-"));
  try {
    const file = path.join(dir, "flow.ts");
    writeFileSync(file, source + flags);
    const programId = (await generateKeyPairSigner()).address;
    const out = build(file, dir, programId, { sbpf: "v3" });
    expect(out.manifest.directV3?.status).toBe(expected);
    const idl = out.idl as unknown as Idl;
    const svm = new LiteSVM();
    svm.addProgramFromFile(programId, out.soPath);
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
  for (const flags of [flow, flow + compact, ...(llvm ? ["\nconst SBPF_V3_DIRECT=true;\n"] : [])]) {
    const mode = flags === flow ? "direct" : flags.includes("COMPACT") ? "native compact" : "LLVM fallback";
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

  it("checks every token owner and extension before reading amounts", async () => {
    const d = await deploy(
      `import {type TokenAccount,type u64} from "typesol";
export function total(a:TokenAccount,b:TokenAccount):u64 {return a.amount+b.amount;}`,
      flow + compact,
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
  it("checks canonical PDA seeds, signs a token transfer and reads the updated amount", async () => {
    const d = await deploy(
      `import {type Signer,type Mut,type AccountInfo,type TokenAccount,type TokenProgram,type u64,findProgramAddressBump,programId,requirePda,require} from "typehelm";
export function payout(owner:Signer,vault:AccountInfo,src:Mut<TokenAccount>,dest:Mut<TokenAccount>,spl:TokenProgram,n:u64):u64{
 const bump=findProgramAddressBump(["escrow",owner.key],programId());
 requirePda(vault,["escrow",owner.key],bump);
 require(src.owner===vault.key && dest.owner===owner.key && src.mint===dest.mint && !src.isFrozen,"invalid");
 spl.transfer(src,dest,vault,n,["escrow",owner.key,bump]);
 return dest.amount;
}`,
      flow + compact,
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
