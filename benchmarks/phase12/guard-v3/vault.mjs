// Replay the dispatcher and single-operation program with independent u64 boundary inputs.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { build } from "../../../dist/compiler/index.js";

const root = process.argv[2];
assert(root, "Pass the output directory printed by optimize.py --guard-v3");
const work = mkdtempSync(join(tmpdir(), "typehelm-vault-"));
const programAddress = JSON.parse(readFileSync("demo/typehelm.json", "utf8")).programs.reward.address;
const payer = await generateKeyPairSigner();
const cell = (await generateKeyPairSigner()).address;
const other = (await generateKeyPairSigner()).address;
const max = (1n << 64n) - 1n;
const half = 1n << 63n;
const values = [0n, 1n, 2n, half - 1n, half, half + 1n, max - 1n, max];
const builds = { standalone: "", balanced: "", preferred: "const SBPF_V3_HOT=10n;", small: "const SBPF_V3_SMALL=true;" };
function encode(tag, words) {
  const data = Buffer.alloc(tag.length + 8 * words.length);
  data.set(tag);
  words.forEach((word, i) => data.writeBigUInt64LE(word, tag.length + 8 * i));
  return data;
}
async function replay(flavor, raw, mode) {
  const file = join(work, "full.ts");
  let source = readFileSync(join(root, flavor, "src/full.ts"), "utf8");
  assert(/SBPF_V3_GUARD\s*=\s*true/.test(source));
  const standalone = mode === "standalone";
  if (standalone) {
    const start = source.indexOf("const OPTIMIZE_CU");
    assert(start > 0);
    source = readFileSync(new URL("./coverage.ts", import.meta.url), "utf8") + "\n" + source.slice(start);
  }
  writeFileSync(file, source + "\n" + builds[mode] + (raw ? "const SBPF_V3_RAW=true;" : ""));
  const { manifest, idl, soPath } = build(file, work, programAddress, { sbpf: "v3" });
  assert.equal(manifest.directV3?.status, "direct");
  const svm = new LiteSVM();
  svm.addProgramFromFile(programAddress, soPath);
  svm.airdrop(payer.address, lamports(10000000000n));
  const record = idl.accounts[0].discriminator;
  const tag = idl.instructions[0].discriminator;
  assert.equal(record.length, raw ? 0 : 8);
  assert.equal(tag.length, raw ? 0 : 1);
  const initial = encode(record, [9n, 77n, 88n, 99n, 100n, 101n]);
  let serial = 0,
    cu = 0;
  async function run(args, expected, opts = {}) {
    const state = opts.state ?? initial;
    svm.setAccount({
      address: cell,
      data: new Uint8Array(state),
      executable: false,
      programAddress: opts.owner ?? programAddress,
      lamports: lamports(10000000n),
      space: BigInt(state.length),
    });
    serial++;
    const instruction = {
      programAddress,
      accounts: [{ address: cell, role: opts.readonly ? AccountRole.READONLY : AccountRole.WRITABLE }],
      data: encode(tag, standalone ? args : [10n, ...args, BigInt(serial - 1)]),
    };
    if (opts.short) instruction.data = instruction.data.subarray(0, -1);
    const tx = await pipe(
      createTransactionMessage({ version: 0 }),
      (msg) => setTransactionMessageFeePayerSigner(payer, msg),
      (msg) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(msg),
      (msg) => appendTransactionMessageInstructions([instruction], msg),
      (msg) => signTransactionMessageWithSigners(msg),
    );
    const result = svm.sendTransaction(tx);
    svm.expireBlockhash();
    if (typeof expected === "number") {
      assert(result instanceof FailedTransactionMetadata);
      assert.equal(Number(String(result.err()).match(/Custom\D*(\d+)/)?.[1]), expected);
    } else {
      assert(!(result instanceof FailedTransactionMetadata));
      cu += Number(result.computeUnitsConsumed());
    }
    assert.deepEqual(Buffer.from(svm.getAccount(cell).data), typeof expected === "number" ? state : encode(record, expected));
  }
  let ok = 0;
  for (const first of [true, false])
    for (const a of values)
      for (const b of values)
        for (const [c, d] of [
          [0n, 0n],
          [0n, 1n],
          [1n, 0n],
          [1n, 1n],
          [max, 1n],
          [half, half],
        ]) {
          const args = first ? [a, b, c, d, max, 0n, 1n, 0n] : [max, 0n, 1n, 0n, a, b, c, d];
          const [x, y, z, w, m, n, u, v] = args;
          const p = x - y - z - w,
            q = m - n - u - v;
          const failed = p < 0n || q < 0n;
          await run(args, failed ? 5100 : [1n, p, q, 0n, 0n, 0n]);
          if (!failed) ok++;
        }
  assert.equal(serial, 768);
  const zero = Array(8).fill(0n);
  await run(zero, 102, { short: true });
  await run(zero, 2000, { readonly: true });
  await run(zero, 3007, { owner: other });
  await run(zero, 3003, { state: initial.subarray(0, -1) });
  if (!raw) await run(zero, 3002, { state: Buffer.alloc(initial.length) });
  console.log([flavor, raw ? "raw" : "tagged", mode, ok, 768 - ok, serial - 768, readFileSync(soPath).length, cu / ok].join(","));
}
try {
  console.log("profile,layout,mode,accepted,underflow,invalid_input,elf_bytes,mean_accepted_cu");
  for (const flavor of ["checked", "compact"]) for (const raw of [false, true]) for (const mode of Object.keys(builds)) await replay(flavor, raw, mode);
} finally {
  rmSync(work, { force: true, recursive: true });
}
