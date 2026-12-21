import { BorshCoder, type Idl } from "@anchor-lang/core";
import { generateKeyPairSigner } from "@solana/kit";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { build, generate } from "../../src/compiler/index.js";
import { BN, customError, expectOk, fundedSigner, ix, send } from "../harness.js";

const direct = "\nconst SBPF_V3_DIRECT = true;\n";
const math = "\nconst OPTIMIZE_CU = true;\nconst SBPF_V3_MATH = true;\nconst SBPF_V3_NATIVE = true;\n";
const imports = 'import {type Signer,type u64,mulDiv,mulDivCeil} from "typehelm";\n';
const fee = "export function fee(owner:Signer,a:u64):u64 {return mulDivCeil(a,35n,10000n);}";
const max = (1n << 64n) - 1n;
const bn = (n: bigint) => new BN(n.toString());
const llvm = process.env.TYPEHELM_V3_LLVM ?? process.env.TYPESOL_V3_LLVM;

async function fixture(run: (file: string, dir: string) => Promise<void>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "typehelm-direct-"));
  try {
    await run(path.join(dir, "sample.ts"), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("direct v3 scalar programs", () => {
  if (llvm)
    it("checks both fee rounding modes at scale and carry boundaries", () =>
      fixture(async (file, dir) => {
        const programId = (await generateKeyPairSigner()).address;
        writeFileSync(
          file,
          imports.replace("mulDiv,", "require,mulDiv,") +
            `
export function calc(x:u64,y:u64):u64 {
 if(y<=16777215n) {require(y<=16777215n,"rate");return mulDivCeil(x,y,100000000000n);}
 return mulDiv(x,y,1000000000000000000n);
}` +
            math +
            direct,
        );
        const out = build(file, dir, programId, { sbpf: "v3" });
        expect(out.manifest.directV3?.status).toBe("fallback");
        expect(out.c).toContain("ts_fraction(");
        expect(out.c).toContain("const uint64_t unit = 1000000000ULL");
        const svm = new LiteSVM();
        svm.addProgramFromFile(programId, out.soPath);
        const idl = out.idl as unknown as Idl;
        const d = { programId, svm, idl, coder: new BorshCoder(idl) };
        const payer = await fundedSigner(svm);
        const scale = 10n ** 18n;
        const cases = [0n, 1n, 16777215n, 16777216n, 999999999n, 1000000000n, scale - 1n, scale, scale + 1n, max];
        for (const x of cases)
          for (const y of cases) {
            const tx = await send(svm, payer, [ix(d, "calc", { x: bn(x), y: bn(y) }, [])]);
            const expected = y <= 16777215n ? (x * y + 99999999999n) / 100000000000n : (x * y) / scale;
            if (expected > max) expect(customError(tx)).toBe(5100);
            else expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe(expected);
          }
      }));
  if (llvm)
    it("retains error ordering and authorization in the multi-account path", () =>
      fixture(async (file, dir) => {
        const programId = (await generateKeyPairSigner()).address;
        const source = imports + "export function inc(a:Signer,b:Signer,v:u64):u64 {return v+1n;}";
        const compact = math + "const COMPACT_ERRORS = true;\n";
        let compactBinary: string | undefined;
        for (const flags of [math, math + direct, compact, compact + direct]) {
          writeFileSync(file, source + flags);
          const out = build(file, dir, programId, { sbpf: "v3" });
          if (flags === compact) compactBinary = out.manifest.binary;
          if (flags === compact + direct) expect(out.manifest.binary).toBe(compactBinary);
          expect(out.c.includes("ts_check_signer(params.ka[0])")).toBe(flags === math + direct);
          const svm = new LiteSVM();
          svm.addProgramFromFile(programId, out.soPath);
          const idl = out.idl as unknown as Idl;
          const d = { programId, svm, idl, coder: new BorshCoder(idl) };
          const payer = await fundedSigner(svm),
            a = await fundedSigner(svm),
            b = await fundedSigner(svm);
          const A = { address: a.address, signer: a },
            B = { address: b.address, signer: b };
          const call = ix(d, "inc", { v: bn(7n) }, [{ address: a.address }]);
          expect(customError(await send(svm, payer, [{ ...call, data: new Uint8Array() }]))).toBe(100);
          expect(customError(await send(svm, payer, [call]))).toBe(3005);
          for (const accounts of [
            [A, { address: b.address }],
            [{ address: a.address }, B],
          ]) {
            expect(customError(await send(svm, payer, [ix(d, "inc", { v: bn(7n) }, accounts)]))).toBe(3010);
          }
          const ok = expectOk(await send(svm, payer, [ix(d, "inc", { v: bn(7n) }, [A, B])]));
          expect(Buffer.from(ok.returnData().data()).readBigUInt64LE()).toBe(8n);
        }
      }));
  it("compiles to deterministic ELF and checks the tag before the signer and arguments", () =>
    fixture(async (file, dir) => {
      const programId = (await generateKeyPairSigner()).address;
      const source = imports.replace("typehelm", "typesol") + fee;
      writeFileSync(file, source + direct);
      const out = build(file, dir, programId, { sbpf: "v3" });
      expect(out.manifest.directV3).toMatchObject({ status: "direct", fractions: 1 });
      const binary = readFileSync(out.soPath);
      expect(createHash("sha256").update(binary).digest("hex")).toBe(out.manifest.binary);
      expect(build(file, dir, programId, { sbpf: "v3" }).manifest.binary).toBe(out.manifest.binary);
      const svm = new LiteSVM();
      svm.addProgramFromFile(programId, out.soPath);
      const idl = out.idl as unknown as Idl;
      const d = { programId, svm, idl, coder: new BorshCoder(idl) };
      const payer = await fundedSigner(svm),
        owner = await fundedSigner(svm);
      const meta = { address: owner.address, signer: owner };
      const call = ix(d, "fee", { a: bn(1n) }, [{ address: owner.address }]);
      for (const [input, status] of [
        [{ ...call, data: new Uint8Array() }, 100],
        [{ ...call, data: new Uint8Array(8).fill(57) }, 101],
        [{ ...call, accounts: [] }, 3005],
        [{ ...call, data: call.data!.slice(0, 8) }, 3010],
        [{ ...call, data: call.data!.slice(0, 8), accounts: ix(d, "fee", { a: bn(1n) }, [meta]).accounts }, 102],
      ] as const) {
        const result = await send(svm, payer, [input]);
        expect(customError(result)).toBe(status);
        if (status === 3010) expect((result as FailedTransactionMetadata).meta().logs()).toContain("Program log: TypeSOL: account must sign");
      }
      for (const a of [0n, 1n, 9999n, 10000n, 10001n, max - 1n, max]) {
        const tx = await send(svm, payer, [ix(d, "fee", { a: bn(a) }, [meta, meta, { address: payer.address }])]);
        expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe((a * 35n + 9999n) / 10000n);
      }
    }));
  it("preserves checked evaluation order, shared locals and compact errors", () =>
    fixture(async (file, dir) => {
      const programId = (await generateKeyPairSigner()).address;
      writeFileSync(
        file,
        imports +
          `/** @discriminator 0x02 */
export function calc(a:u64,b:u64,c:u64):u64 {
 const x=a*b;
 const y=x+x;
 return (y-c)/b + mulDiv(x,17n,100n) % c;
}` +
          direct +
          math +
          "const COMPACT_ERRORS=true;",
      );
      const out = build(file, dir, programId, { sbpf: "v3" });
      expect(out.manifest.directV3?.status).toBe("direct");
      const svm = new LiteSVM();
      svm.addProgramFromFile(programId, out.soPath);
      const idl = out.idl as unknown as Idl;
      const d = { programId, svm, idl, coder: new BorshCoder(idl) };
      const payer = await fundedSigner(svm);
      for (const [a, b, c] of [
        [0n, 0n, 1n],
        [1n, 0n, 0n],
        [max, 2n, 0n],
        [max, 1n, 1n],
        [1n, 2n, 0n],
        [5n, 4n, 3n],
        [1n << 60n, 3n, 13n],
      ]) {
        const tx = await send(svm, payer, [ix(d, "calc", { a: bn(a), b: bn(b), c: bn(c) }, [])]);
        const x = a * b;
        if (x * 2n > max || x * 2n < c || !b || !c) {
          expect(customError(tx)).toBe(x * 2n > max || x * 2n < c ? 5100 : 5101);
          expect((tx as FailedTransactionMetadata).meta().logs().join(" ")).not.toContain("TypeSOL:");
        } else expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe((2n * x - c) / b + (((x * 17n) / 100n) % c));
      }
    }));
  it("rejects invalid opt-in values and keeps earlier targets byte identical", () =>
    fixture(async (file, dir) => {
      const id = (await generateKeyPairSigner()).address;
      writeFileSync(file, imports + fee + direct.replace("true", "1n"));
      expect(() => generate(file)).toThrow(/must be true or false/);
      for (const sbpf of ["v0", "v1", "v2"] as const) {
        writeFileSync(file, imports + fee);
        const old = build(file, dir, id, { sbpf });
        writeFileSync(file, imports + fee + direct);
        const current = build(file, dir, id, { sbpf });
        expect(current.manifest.directV3).toBeUndefined();
        expect(current.manifest.binary).toBe(old.manifest.binary);
        expect(current.idl).toEqual(old.idl);
      }
    }));
  if (llvm)
    it("keeps wide ratios, unsupported bodies and profiling on the existing backend", () =>
      fixture(async (file, dir) => {
        const id = (await generateKeyPairSigner()).address;
        for (const body of [
          fee,
          "export function calc(a:u64):u64 {return mulDiv(a,a,1000000000000000000n);}",
          "export function calc(a:u64):u64 {return mulDivCeil(a,5n,0n);}",
        ]) {
          writeFileSync(file, imports + body + math + direct);
          const current = build(file, dir, id, { sbpf: "v3", profile: body === fee });
          expect(current.manifest.directV3?.status).toBe("fallback");
        }
      }));
});
