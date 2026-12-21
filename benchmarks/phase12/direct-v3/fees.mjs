// Compare identical instructions and return data on the two TypeHelm paths.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

const work = mkdtempSync(join(tmpdir(), "typehelm-fees-"));
const programAddress = JSON.parse(readFileSync("demo/typehelm.json", "utf8")).programs.reward.address;
const owner = await generateKeyPairSigner();
const max = (1n << 64n) - 1n;
const amounts = [0n, 1n, 9999n, 10000n, 10001n, max - 1n, max];
let seed = 52017n;
while (amounts.length < 1024) amounts.push((seed = (seed * 6364136223846793005n + 1442695040888963407n) & max));

async function measure(signed, ceil, direct) {
  const source = `import {type Signer,type u64,mulDiv,mulDivCeil} from "typehelm";
const OPTIMIZE_CU=true;
const SBPF_V3_FAST=true;
const SBPF_V3_MATH=true;
const SBPF_V3_NATIVE=true;
export function charge(${signed ? "owner:Signer," : ""}amount:u64):u64 {
  return ${ceil ? "mulDivCeil" : "mulDiv"}(amount,35n,10000n);
}
${direct ? "const SBPF_V3_DIRECT=true;" : ""}`;
  const file = join(work, "charge.ts");
  writeFileSync(file, source);
  const built = build(file, work, programAddress, { sbpf: "v3" });
  assert.equal(built.manifest.directV3?.status, direct ? "direct" : undefined);
  const svm = new LiteSVM();
  svm.addProgramFromFile(programAddress, built.soPath);
  svm.airdrop(owner.address, lamports(10000000000n));
  const tag = Buffer.from(built.idl.instructions[0].discriminator);
  const cu = [];
  for (const a of amounts) {
    const data = Buffer.alloc(tag.length + 8);
    tag.copy(data);
    data.writeBigUInt64LE(a, tag.length);
    const accounts = signed ? [{ address: owner.address, role: AccountRole.READONLY_SIGNER, signer: owner }] : [];
    const tx = await pipe(
      createTransactionMessage({ version: 0 }),
      (msg) => setTransactionMessageFeePayerSigner(owner, msg),
      (msg) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(msg),
      (msg) => appendTransactionMessageInstructions([{ programAddress, accounts, data }], msg),
      (msg) => signTransactionMessageWithSigners(msg),
    );
    const meta = svm.sendTransaction(tx);
    if (meta instanceof FailedTransactionMetadata) throw Error(String(meta.err()));
    assert.equal(Buffer.from(meta.returnData().data()).readBigUInt64LE(), (a * 35n + (ceil ? 9999n : 0n)) / 10000n);
    cu.push(Number(meta.computeUnitsConsumed()));
    svm.expireBlockhash();
  }
  return { cu, idl: built.idl, bytes: statSync(built.soPath).size };
}
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
try {
  console.log("signers,rounding,calls,native_bytes,direct_bytes,native_cu,direct_cu,faster,tied,slower");
  for (const signed of [false, true])
    for (const ceil of [false, true]) {
      const a = await measure(signed, ceil, false),
        b = await measure(signed, ceil, true);
      assert.deepEqual(a.idl, b.idl);
      const delta = b.cu.map((v, i) => v - a.cu[i]);
      console.log(
        [
          Number(signed),
          ceil ? "ceil" : "floor",
          delta.length,
          a.bytes,
          b.bytes,
          mean(a.cu),
          mean(b.cu),
          ...[-1, 0, 1].map((sign) => delta.filter((v) => Math.sign(v) === sign).length),
        ].join(","),
      );
    }
} finally {
  rmSync(work, { recursive: true, force: true });
}
