// Replay the same state, alias patterns and arguments through LLVM and direct v3.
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

const work = mkdtempSync(join(tmpdir(), "typehelm-flow-"));
const programAddress = JSON.parse(readFileSync("demo/typehelm.json", "utf8")).programs.reward.address;
const owner = await generateKeyPairSigner();
const max = (1n << 64n) - 1n;

const first = (await generateKeyPairSigner()).address;
const second = (await generateKeyPairSigner()).address;
const source = `import {type Mut,type Account,type u64,require,mulDivCeil} from "typehelm";
/** @discriminator 0x2b00000000000000 */
export interface Cell { value:u64; }
export function run(a:Mut<Cell>, b:Account<Cell>,x:u64,y:u64):u64 {
 const before=b.value;
 if(x===1n || y===0n){
   a.value+=x;
   if(y===0n)return b.value;
 }else if(x>0n && x<=1024n){
   require(y<=1000000n,"range");
   const q=x*y;
   if(q<=a.value){
     a.value-=q;
   }else{
     a.value=mulDivCeil(q,35n,10000n);
   }
 }else{
   if(before===0n && y>1n)return a.value;
   a.value=x*y;
 }
 if(a.value>before || b.value===0n)return b.value;
 const divisor=a.value;
 return before/divisor;
}
const SBPF_V3_DIRECT=true;
const SBPF_V3_NATIVE=true;
`;

function compile(compact, direct) {
  const file = join(work, "run.ts");
  writeFileSync(file, source + (compact ? "const COMPACT_ERRORS=true;\n" : "") + (direct ? "const SBPF_V3_FLOW=true;\n" : ""));
  const built = build(file, work, programAddress, { sbpf: "v3" });
  assert.equal(built.manifest.directV3?.status, direct ? "direct" : "fallback");
  const svm = new LiteSVM();
  svm.addProgramFromFile(programAddress, built.soPath);
  svm.airdrop(owner.address, lamports(10000000000n));
  return { svm, idl: built.idl };
}
function cell(svm, address, value) {
  const data = Buffer.alloc(16);
  data.writeBigUInt64LE(43n);
  data.writeBigUInt64LE(value, 8);
  svm.setAccount({ address, data: new Uint8Array(data), executable: false, programAddress, lamports: lamports(10000000n), space: 16n });
}

function expected(a, b, x, y, alias) {
  const before = alias ? a : b;
  const initial = a;
  const fail = (code) => ({ code, state: initial });
  if (x === 1n || y === 0n) {
    a += x;
    if (a > max) return fail(5100);
    if (y === 0n) return { code: 0, state: a, result: alias ? a : b };
  } else if (x > 0n && x <= 1024n) {
    if (y > 1000000n) return fail(6000);
    const q = x * y;
    a = q <= a ? a - q : (q * 35n + 9999n) / 10000n;
  } else {
    if (before === 0n && y > 1n) return { code: 0, state: a, result: a };
    if (x * y > max) return fail(5100);
    a = x * y;
  }
  const current = alias ? a : b;
  if (a > before || current === 0n) return { code: 0, state: a, result: current };
  if (a === 0n) return fail(5101);
  return { code: 0, state: a, result: before / a };
}

async function run({ svm, idl }, a, b, x, y, alias, extra) {
  cell(svm, first, a);
  cell(svm, second, b);
  const accounts = [
    { address: first, role: AccountRole.WRITABLE },
    { address: alias ? first : second, role: AccountRole.READONLY },
  ];
  if (extra) accounts.push({ address: first, role: AccountRole.READONLY });
  const tag = Buffer.from(idl.instructions[0].discriminator);
  const data = Buffer.alloc(tag.length + 16);
  tag.copy(data);
  data.writeBigUInt64LE(x, tag.length);
  data.writeBigUInt64LE(y, tag.length + 8);
  const tx = await pipe(
    createTransactionMessage({ version: 0 }),
    (msg) => setTransactionMessageFeePayerSigner(owner, msg),
    (msg) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(msg),
    (msg) => appendTransactionMessageInstructions([{ programAddress, accounts, data }], msg),
    (msg) => signTransactionMessageWithSigners(msg),
  );
  const meta = svm.sendTransaction(tx);

  svm.expireBlockhash();
  const state = Buffer.from(svm.getAccount(first).data).readBigUInt64LE(8);
  assert.equal(Buffer.from(svm.getAccount(second).data).readBigUInt64LE(8), b);
  const failed = meta instanceof FailedTransactionMetadata;
  const txMeta = failed ? meta.meta() : meta;
  const logs = txMeta.logs().filter((s) => s.startsWith("Program log:"));
  const trace = failed
    ? { code: Number(String(meta.err()).match(/Custom\D*(\d+)/)?.[1]), state }
    : { code: 0, state, result: Buffer.from(txMeta.returnData().data()).readBigUInt64LE() };
  return { trace, logs, cu: Number(txMeta.computeUnitsConsumed()) };
}

try {
  console.log("profile,code,calls,llvm_mean_cu,direct_mean_cu,faster,tied,slower");
  for (const compact of [false, true]) {
    const old = compile(compact, false),
      direct = compile(compact, true);
    assert.deepEqual(old.idl, direct.idl);
    let seed = 208713n;
    const random = () => (seed = (seed * 6364136223846793005n + 1442695040888963407n) & max);
    const pick = (n) => [max, 0n, 1n, 2n, 1024n, 1025n, random(), random() % 512n, random() % 2000000n][n % 9];
    const groups = new Map();
    for (let i = 0; i < 2048; i++) {
      const args = [pick(i), pick(Math.floor(i / 9)), pick(i % 5 === 2 ? 7 : Math.floor(i / 17)), pick(Math.floor(i / 31)), i % 2 === 0, i % 3 === 0];
      const baseline = await run(old, ...args),
        current = await run(direct, ...args);
      assert.deepEqual(current.trace, expected(...args), "BigInt case " + i);
      assert.deepEqual(current.trace, baseline.trace, "LLVM case " + i);
      assert.deepEqual(current.logs, baseline.logs, "Log case " + i);
      const { code } = current.trace;
      const row = groups.get(code) ?? [0, 0, 0, 0, 0, 0];
      row[0]++;
      row[1] += baseline.cu;
      row[2] += current.cu;
      row[4 + Math.sign(current.cu - baseline.cu)]++;
      groups.set(code, row);
    }
    assert.equal(groups.size, 4);
    for (const [code, [n, oldCU, newCU, ...counts]] of groups) {
      console.log([compact ? "compact" : "checked", code, n, (oldCU / n).toFixed(4), (newCU / n).toFixed(4), ...counts].join(","));
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
