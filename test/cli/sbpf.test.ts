import { type Idl, BorshCoder } from "@anchor-lang/core";
import { generateKeyPairSigner } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildForTest, findWorkspace } from "../../src/workspace.js";
import { fixedFrames, sbfCflags } from "../../src/compiler/toolchain.js";
import { build, SBPF_VERSIONS, V3_TOOLCHAIN } from "../../src/compiler/index.js";
import { BN, SYSTEM_PROGRAM, expectOk, fundedSigner, ix, pda, send } from "../harness.js";

const cli = fileURLToPath(new URL("../../dist/bin.js", import.meta.url));
const v3 = process.env.TYPEHELM_V3_LLVM ?? process.env.TYPESOL_V3_LLVM;
const COUNTER = fileURLToPath(new URL("../../examples/counter.ts", import.meta.url));

describe("SBPF versions", () => {
  it("keeps v0 as the default and only enables static calls for v3", () => {
    expect(sbfCflags()).toEqual(sbfCflags("v0"));
    expect(SBPF_VERSIONS.filter(fixedFrames)).toEqual(["v0", "v3"]);
    expect(sbfCflags("v3")).toContain("-Wframe-larger-than=4096");
    expect(sbfCflags("v3")).not.toContain("-fPIC");
    expect(SBPF_VERSIONS.filter((target) => sbfCflags(target).includes("+static-syscalls"))).toEqual(["v3"]);
  });

  it("refuses missing native tools and historical TypeSOL images for v3", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "typehelm-no-llvm-"));
    try {
      const run = (args: string[]) =>
        execFileSync(process.execPath, [cli, "build", COUNTER, "--sbpf", "v3", "--out", dir, ...args], {
          cwd: dir,
          stdio: "pipe",
          env: { ...process.env, TYPEHELM_V3_LLVM: dir },
        });
      expect(() => run([])).toThrow(/TYPEHELM_V3_LLVM/);
      for (const legacy of [
        ["--typesol-version", "0.51.0"],
        ["--release-record", "unused.json"],
      ]) {
        expect(() => run(["--docker", ...legacy])).toThrow(/Historical TypeSOL images do not support SBPF v3/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const sbpf of SBPF_VERSIONS) {
    // The standard v1.52 installation has no v3 libraries.
    if (sbpf === "v3" && !v3) continue;
    it(`builds and runs examples/counter.ts for SBPF ${sbpf}`, async () => {
      const id = (await generateKeyPairSigner()).address;
      const out = build(COUNTER, mkdtempSync(path.join(os.tmpdir(), `typesol-${sbpf}-`)), id, { sbpf });
      // e_flags in the ELF header carry the SBPF version (0 for v0).
      const flags = readFileSync(out.soPath).readUInt32LE(0x30);
      expect(flags).toBe(sbpf === "v0" ? 0 : Number(sbpf.slice(1)));
      const svm = new LiteSVM();
      svm.addProgramFromFile(id, out.soPath);
      const d = { svm, programId: id, coder: new BorshCoder(out.idl as unknown as Idl), idl: out.idl as unknown as Idl };
      const alice = await fundedSigner(svm);
      const [counter] = await pda(id, ["counter", alice.address]);
      expectOk(
        await send(svm, alice, [
          ix(d, "initialize", {}, [
            { address: alice.address, signer: alice, writable: true },
            { address: counter, writable: true },
            { address: SYSTEM_PROGRAM },
          ]),
        ]),
      );
      expectOk(
        await send(svm, alice, [
          ix(d, "increment", { by: new BN(3) }, [
            { address: alice.address, signer: alice },
            { address: counter, writable: true },
          ]),
        ]),
      );
    });
  }

  if (v3) {
    it("returns a wide product through the v3 register ABI", async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "typehelm-v3-muldiv-"));
      try {
        const entry = path.join(dir, "ratio.ts");
        writeFileSync(
          entry,
          `import { mulDivCeil, type u64 } from "typehelm";
export function ratio(a: u64, b: u64, divisor: u64): u64 {
  return mulDivCeil(a, b, divisor);
}`,
        );
        const programId = (await generateKeyPairSigner()).address;
        const out = build(entry, dir, programId, { sbpf: "v3" });
        const svm = new LiteSVM();
        svm.addProgramFromFile(programId, out.soPath);
        const idl = out.idl as unknown as Idl;
        const d = { svm, programId, coder: new BorshCoder(idl), idl };
        const payer = await fundedSigner(svm);
        for (const [a, b, divisor] of [
          [200n, 11_136_809_032n, 10_000n],
          [(1n << 63n) + 1n, (1n << 61n) + 5n, 1n << 62n],
        ]) {
          const args = { a: new BN(a.toString()), b: new BN(b.toString()), divisor: new BN(divisor.toString()) };
          const result = expectOk(await send(svm, payer, [ix(d, "ratio", args, [])]));
          expect(Buffer.from(result.returnData().data()).readBigUInt64LE()).toBe((a * b + divisor - 1n) / divisor);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("reuses v3 workspace builds and invalidates stale inputs and target changes", () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "typehelm-v3-workspace-"));
      try {
        writeFileSync(path.join(dir, "counter.ts"), readFileSync(COUNTER, "utf8").replaceAll('"typehelm"', '"typesol"'));
        writeFileSync(
          path.join(dir, "typesol.json"),
          JSON.stringify({
            programs: { counter: { path: "counter.ts", address: "11111111111111111111111111111112" } },
            sbpf: "v3",
          }),
        );
        const ws = findWorkspace(dir)!;
        const first = buildForTest(ws, "counter");
        const file = first.soPath.replace(/\.so$/, ".build.json");
        const manifest = JSON.parse(readFileSync(file, "utf8"));
        expect(manifest).toMatchObject({ sbpf: "v3", clang: V3_TOOLCHAIN.clang, platformTools: "v1.56" });
        for (const key of ["<runtime>/sbpf-v3.c", "<runtime>/sbpf-v3.ld"]) expect(manifest.sources[key]).toMatch(/^[a-f0-9]{64}$/);
        expect(buildForTest(ws, "counter").rebuilt).toBe(false);
        delete manifest.sources["<runtime>/sbpf-v3.ld"];
        writeFileSync(file, JSON.stringify(manifest));
        expect(buildForTest(ws, "counter").rebuilt).toBe(true);
        const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8" });
        expect(run("verify", "counter", first.soPath)).toContain("sbpf v3");
        run("build", "--sbpf", "v0");
        expect(readFileSync(first.soPath).readUInt32LE(48)).toBe(0);
        expect(buildForTest(ws, "counter").rebuilt).toBe(true);
        expect(readFileSync(first.soPath).readUInt32LE(48)).toBe(3);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60000);

    it("executes clock, stack height and wide arithmetic on v3", async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "typehelm-v3-runtime-"));
      try {
        const entry = path.join(dir, "probe.ts");
        writeFileSync(
          entry,
          `import { currentSlot, stackHeight, u128 } from "typehelm";
export function probe(value: u128): u128 {
  const slot = currentSlot();
  return ((value >> slot) << stackHeight()) / u128(slot) + u128(stackHeight());
}`,
        );
        const programId = (await generateKeyPairSigner()).address;
        const out = build(entry, dir, programId, { sbpf: "v3", profile: true });
        const svm = new LiteSVM();
        svm.warpToSlot(7n);
        svm.addProgramFromFile(programId, out.soPath);
        const idl = out.idl as unknown as Idl;
        const d = { svm, programId, coder: new BorshCoder(idl), idl };
        const value = (1n << 109n) + 123n;
        const tx = await send(svm, await fundedSigner(svm), [ix(d, "probe", { value: new BN(value.toString()) }, [])]);
        const bytes = Buffer.from(expectOk(tx).returnData().data());
        expect(bytes.readBigUInt64LE() + (bytes.readBigUInt64LE(8) << 64n)).toBe(((value >> 7n) << 1n) / 7n + 1n);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
