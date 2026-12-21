import { BorshCoder, type Idl } from "@anchor-lang/core";
import { type Address, generateKeyPairSigner, lamports } from "@solana/kit";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { build, generate, SBPF_VERSIONS } from "../../src/compiler/index.js";
import { sbfCflags } from "../../src/compiler/toolchain.js";
import { BN, customError, expectOk, fundedSigner, ix, pda, send, TOKEN_2022, TOKEN_PROGRAM } from "../harness.js";

async function temporary(run: (file: string, dir: string) => Promise<void>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "typehelm-cu-"));
  try {
    await run(path.join(dir, "test.ts"), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const canonical = `import {type AccountInfo,type Signer, findProgramAddressBump, programId, requirePda} from "typesol";
export function check(user: Signer, vault: AccountInfo): void {
  const bump = findProgramAddressBump(["vault", user.key], programId());
  requirePda(vault, ["vault", user.key], bump);
}`;
const opt = "\nconst OPTIMIZE_CU = true;\n";
const compact = "\nconst COMPACT_ERRORS = true;\n";
const fast = "\nconst SBPF_V3_FAST = true;\n";
const math = "\nconst SBPF_V3_MATH = true;\n";
const native = "\nconst SBPF_V3_NATIVE = true;\n";
const v3 = process.env.TYPEHELM_V3_LLVM ?? process.env.TYPESOL_V3_LLVM;

describe("optional compute optimizations", () => {
  it("reuses only the same canonical address and preserves default output", () =>
    temporary(async (file) => {
      const emit = (src: string) => {
        writeFileSync(file, src);
        return generate(file).c;
      };
      const original = emit(canonical);
      expect(original).toContain("ts_require_pda_fit(");
      expect(emit(canonical + opt.replace("true", "false") + compact.replace("true", "false"))).toBe(original);
      expect(emit(canonical + opt)).toContain("ts_check_canonical_pda(");
      for (const variant of [
        canonical.replace("const bump", "let bump"),
        canonical.replace("programId()", "user.key"),
        canonical.replace('["vault"', '["other"'),
        canonical.replace("], bump);", "], 1n);"),
        canonical.replace("requirePda(vault", "const again = bump; requirePda(vault"),
      ])
        expect(emit(variant + opt)).toContain("ts_require_pda_fit(");
      for (const flag of [opt, compact, fast, math, native]) expect(() => emit(canonical + flag.replace("true", "42n"))).toThrow(/must be true or false/);
    }));

  it("keeps the register policy and specialized decoder opt-in on v3", () =>
    temporary(async (file, dir) => {
      expect(sbfCflags("v3")).not.toContain("-DTS_FAST_V3=1");
      expect(sbfCflags("v3", true)).toContain("-regalloc-csr-first-time-cost=50");
      const id = (await generateKeyPairSigner()).address;
      for (const sbpf of ["v0", "v1", "v2"] as const) {
        expect(sbfCflags(sbpf, true)).toEqual(sbfCflags(sbpf));
        writeFileSync(file, canonical + opt);
        const baseline = readFileSync(build(file, dir, id, { sbpf }).soPath);
        writeFileSync(file, canonical + opt + fast);
        expect(readFileSync(build(file, dir, id, { sbpf }).soPath)).toEqual(baseline);
        writeFileSync(file, canonical + opt + math);
        expect(readFileSync(build(file, dir, id, { sbpf }).soPath)).toEqual(baseline);
        writeFileSync(file, canonical + opt + math + native);
        const legacy = build(file, dir, id, { sbpf });
        expect(legacy.manifest.nativeV3).toBeUndefined();
        expect(readFileSync(legacy.soPath)).toEqual(baseline);
      }
    }));

  if (v3)
    it("decodes classic and extended token accounts with the same keys, lengths and error codes", () =>
      temporary(async (file, dir) => {
        const programId = (await generateKeyPairSigner()).address;
        const first = (await generateKeyPairSigner()).address;
        const second = (await generateKeyPairSigner()).address;
        const src = `import {type TokenAccount,type u64} from "typehelm";
export function total(a:TokenAccount,b:TokenAccount,delta:u64):u64 {
  return a.amount+b.amount+delta;
}`;
        let previous: unknown;
        for (const flags of [opt, opt + fast, opt + fast + native]) {
          writeFileSync(file, src + flags);
          const out = build(file, dir, programId, { sbpf: "v3" });
          if (flags.includes(native)) {
            const report = out.manifest.nativeV3;
            expect(report?.status).toBe("optimized");
            if (report?.status === "optimized") expect(report.outputSlots).toBeLessThan(report.inputSlots);
          }
          if (previous) expect(out.idl).toEqual(previous);
          previous = out.idl;
          const svm = new LiteSVM();
          svm.addProgramFromFile(programId, out.soPath);
          const idl = out.idl as unknown as Idl;
          const d = { svm, programId, idl, coder: new BorshCoder(idl) };
          const payer = await fundedSigner(svm);
          const token = (address: Address, amount: bigint, size: number, owner: Address = TOKEN_PROGRAM) => {
            const data = Buffer.alloc(size);
            data.writeBigUInt64LE(amount, 64);
            data[108] = 1;
            if (size > 165) data[165] = 2;
            svm.setAccount({
              address,
              data: new Uint8Array(data),
              lamports: lamports(10_000_000n),
              executable: false,
              space: BigInt(size),
              programAddress: owner,
            });
          };
          token(first, 11n, 165);
          token(second, 7n, 165);
          const call = (...keys: (typeof first)[]) =>
            send(svm, payer, [
              ix(
                d,
                "total",
                { delta: new BN(2) },
                keys.map((address) => ({ address })),
              ),
            ]);
          const value = async (...keys: (typeof first)[]) =>
            Buffer.from(
              expectOk(await call(...keys))
                .returnData()
                .data(),
            ).readBigUInt64LE();
          expect(await value(first, second)).toBe(20n);
          expect(await value(first, first)).toBe(24n);
          expect(await value(first, second, first)).toBe(20n);
          expect(customError(await call(first))).toBe(3005);
          token(first, 13n, 182, TOKEN_2022);
          expect(await value(first, second)).toBe(22n);
          token(first, 11n, 165, programId);
          expect(customError(await call(first, second))).toBe(3007);
        }
      }));

  for (const sbpf of SBPF_VERSIONS) {
    if (sbpf === "v3" && !v3) continue;
    for (const backend of sbpf === "v3" ? ["", fast, math, math + native] : [""])
      it(`preserves checked arithmetic on ${sbpf}${backend.includes(native) ? " with native v3" : backend === math ? " with v3 math" : backend ? " with register returns" : ""}`, () =>
        temporary(async (file, dir) => {
          writeFileSync(
            file,
            `import {type u64, mulDiv, mulDivCeil} from "typehelm";
export function calc(a:u64, b:u64, c:u64, mode:u64):u64 {
 if (mode === 0n) return mulDiv(a,b,c);
 if (mode === 1n) return mulDivCeil(a,b,c);
 return a*b;
}` +
              opt +
              compact +
              backend,
          );
          const programId = (await generateKeyPairSigner()).address;
          const out = build(file, dir, programId, { sbpf });
          if (backend.includes(native)) {
            const report = out.manifest.nativeV3;
            expect(["optimized", "unchanged"]).toContain(report?.status);
            expect(build(file, dir, programId, { sbpf }).manifest.binary).toBe(out.manifest.binary);
          } else expect(out.manifest.nativeV3).toBeUndefined();
          const svm = new LiteSVM();
          svm.addProgramFromFile(programId, out.soPath);
          const idl = out.idl as unknown as Idl;
          const d = { svm, programId, coder: new BorshCoder(idl), idl };
          const payer = await fundedSigner(svm);
          const base = 1n << 32n;
          const max = base * base - 1n;
          const samples = [
            [0n, max, 1n],
            [max, 0n, 0n],
            [max, max, max],
            [max, max, max - 1n],
            [max, 2n, 2n],
            [base, base, base - 1n],
            [base + 1n, max, base],
            [base + 1n, base + 1n, base + 2n],
            [max - 1n, max - 1n, max - 2n],
            [max, base - 2n, base - 1n],
            [max - 7n, base + 15n, 1n << 63n],
          ];
          let seed = 187n;
          const draw = () => (seed = (seed * 6364136223846793005n + 1442695040888963407n) & max);
          for (let i = 0; i < 80; i++) samples.push([draw(), draw(), draw()]);
          const bn = (x: bigint) => new BN(x.toString());
          for (const [a, b, c] of samples)
            for (const mode of [0n, 1n, 2n]) {
              const inst = ix(d, "calc", { a: bn(a), b: bn(b), c: bn(c), mode: bn(mode) }, []);
              const tx = await send(svm, payer, [inst]);
              if (mode !== 2n && !c) {
                expect(customError(tx)).toBe(5101);
                continue;
              }
              const expected = mode === 2n ? a * b : (a * b + mode * (c - 1n)) / c;
              if (expected > max) expect(customError(tx)).toBe(5100);
              else expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe(expected);
            }
          const inst = ix(d, "calc", { a: bn(1n), b: bn(2n), c: bn(3n), mode: bn(0n) }, []);
          expect(customError(await send(svm, payer, [{ ...inst, data: inst.data!.slice(0, -1) }]))).toBe(102);
        }));
  }

  it("narrows immutable u64 operands only after a dominating guard", () =>
    temporary(async (file) => {
      const compile = (body: string, sbpfV3 = true) => {
        writeFileSync(
          file,
          `import {type u64, require} from "typehelm";
export function calc(a:u64, b:u64):u64 { ${body} }` + math,
        );
        return generate(file, { sbpfV3 }).c;
      };
      const safe = 'require(a <= 4294967295n && b < 4294967296n, "range"); const x = a*b; return x + 1n;';
      expect(compile(safe)).not.toContain("ts_mul_overflow_u64(");
      expect(compile(safe)).not.toContain("ts_add_overflow_u64(");
      expect(compile(safe, false)).toContain("ts_mul_overflow_u64(");
      for (const body of [
        'if (b > 0n) { require(a <= 3n, "range"); } return a*4n;',
        'require(a <= 3n || b <= 3n, "range"); return a*4n;',
        'let x = a; require(x <= 3n, "range"); x = b; return x*4n;',
        'require(a <= 4294967296n && b <= 4294967296n, "range"); return a*b;',
      ])
        expect(compile(body)).toContain("ts_mul_overflow_u64(");
    }));

  if (v3)
    it("matches BigInt across fixed-point scale, carry and overflow boundaries", () =>
      temporary(async (file, dir) => {
        writeFileSync(
          file,
          `import {type u64, require, mulDiv, mulDivCeil} from "typesol";
export function calc(a:u64, b:u64, mode:u64):u64 {
  if (mode === 0n) return mulDiv(a,b,1000000000000000000n);
  if (mode === 1n) return mulDiv(a,b,4294967297n);
  if (mode === 2n) return mulDiv(a,b,9223372036854775808n);
  if (mode === 3n) return mulDiv(a,b,18446744073709551615n);
  if (mode === 4n) return mulDiv(a,b,1000000000000n);
  require(b <= 4294967296n,"rate");
  if (mode === 5n) return mulDivCeil(a,b,4294967296n);
  if (mode === 6n) return mulDiv(b,a,4294967296n);
  require(a <= 10000n && b > 0n,"small");
  return mulDivCeil(a,1234n,b);
}` + math,
        );
        const programId = (await generateKeyPairSigner()).address;
        const out = build(file, dir, programId, { sbpf: "v3" });
        const code = generate(file, { sbpfV3: true }).c;
        expect(code).toContain("ts_fraction(");
        expect(code.match(/unsigned __int128 ts_scale_result_/g)).toHaveLength(4);
        const svm = new LiteSVM();
        svm.addProgramFromFile(programId, out.soPath);
        const idl = out.idl as unknown as Idl;
        const d = { svm, programId, coder: new BorshCoder(idl), idl };
        const payer = await fundedSigner(svm);
        const max = (1n << 64n) - 1n;
        const bn = (x: bigint) => new BN(x.toString());
        const scales = [10n ** 18n, 4294967297n, 1n << 63n, max, 10n ** 12n, 1n << 32n, 1n << 32n];
        let seed = 90210n;
        const draw = () => (seed = (seed * 6364136223846793005n + 1442695040888963407n) & max);
        for (let mode = 0; mode <= 7; mode++) {
          const scale = scales[mode] ?? 10000n;
          const pairs = [
            [0n, max],
            [max, max],
            [max, scale],
            [scale, max],
            [max, scale - 1n],
            [max - 1n, 1n],
            [1n, 0n],
            [1n, 1n],
            [max, (scale + 1n) & max],
          ];
          for (let i = 0; i < 60; i++) pairs.push([draw(), draw()]);
          for (let [a, b] of pairs) {
            if (mode >= 5) b %= 4294967297n;
            if (mode === 7) {
              a %= 10001n;
              b = b || 1n;
            }
            const tx = await send(svm, payer, [ix(d, "calc", { a: bn(a), b: bn(b), mode: bn(BigInt(mode)) }, [])]);
            const expected = mode === 7 ? (a * 1234n + b - 1n) / b : (a * b + (mode === 5 ? scale - 1n : 0n)) / scale;
            if (expected > max) expect(customError(tx)).toBe(5100);
            else expect(Buffer.from(expectOk(tx).returnData().data()).readBigUInt64LE()).toBe(expected);
          }
        }
      }));

  it("checks the derived key with duplicate and extra accounts, including the original error log", () =>
    temporary(async (file, dir) => {
      const programId = (await generateKeyPairSigner()).address;
      for (const flags of ["", opt, opt + compact]) {
        writeFileSync(file, canonical + flags);
        const out = build(file, dir, programId);
        const svm = new LiteSVM();
        svm.addProgramFromFile(programId, out.soPath);
        const idl = out.idl as unknown as Idl;
        const d = { svm, programId, coder: new BorshCoder(idl), idl };
        const signer = await fundedSigner(svm);
        const [address] = await pda(programId, ["vault", signer.address]);
        const user = { address: signer.address, signer };
        expectOk(await send(svm, signer, [ix(d, "check", {}, [user, { address }, user])]));
        expect(customError(await send(svm, signer, [ix(d, "check", {}, [user])]))).toBe(3005);
        const failed = await send(svm, signer, [ix(d, "check", {}, [user, user])]);
        expect(customError(failed)).toBe(2006);
        const logs = (failed as FailedTransactionMetadata)
          .meta()
          .logs()
          .filter((x) => x.includes("TypeSOL:"));
        expect(logs).toEqual(flags.includes("COMPACT_ERRORS") ? [] : ["Program log: TypeSOL: PDA seeds do not match account"]);
      }
    }));
});
