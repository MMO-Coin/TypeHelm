// Compare Phase 24 and Phase 25 on identical arithmetic inputs.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { build } from "../../../dist/compiler/index.js";

const work = mkdtempSync(join(tmpdir(), "typehelm-finance-"));
const programAddress = JSON.parse(readFileSync("demo/typehelm.json", "utf8")).programs.reward.address;
const owner = await generateKeyPairSigner();
const max = (1n << 64n) - 1n;

const source = `import {type u64,mulDiv,mulDivCeil,require} from "typehelm";
export function quote(x:u64,y:u64,d:u64,mode:u64):u64 {
  if(mode===0n)return mulDiv(x,y,d);
  if(mode===1n)return mulDivCeil(x,y,d);
  if(mode===2n)return mulDiv(x,y,1000000000000000000n);
  require(x<=1000000000000000000n && y<=1000000000000000000n,"scale");
  if(mode===3n)return mulDiv(x,y,1000000000000000000n);
  return mulDiv(x,x,1000000000000000000n);
}`;
const flags = `
const OPTIMIZE_CU=true;
const SBPF_V3_FAST=true;
const SBPF_V3_MATH=true;
const SBPF_V3_NATIVE=true;
const SBPF_V3_DIRECT=true;
const SBPF_V3_FLOW=true;
const SBPF_V3_FINANCE=true;
const SBPF_V3_FUSION=true;
const SBPF_V3_DISPATCH=true;
const SBPF_V3_DECODE=true;
const SBPF_V3_REDUCE=true;
const SBPF_V3_ABI=true;
`;
const scale = 10n ** 18n,
  base = 1n << 32n;
const bounds = [0n, 1n, 2n, 3n, base - 1n, base, base + 1n, scale - 1n, scale, scale + 1n, 1n << 63n, max - 1n, max];
const cases = [];
for (const x of bounds) for (const y of bounds) for (const d of bounds) cases.push([x, y, d]);
let seed = 52019n;
function random() {
  seed = (seed * 6364136223846793005n + 1442695040888963407n) & max;
  return seed;
}
while (cases.length < 4096) {
  const x = random(),
    y = random(),
    high = (x * y) >> 64n;
  // high+1 is the smallest divisor that fits before rounding.
  const d = [high, high + 1n, (high + 2n) & max, random(), random() >> 32n, x, y, base + (random() % base)][cases.length % 8];
  cases.push([x, y, d]);
}
function compile(compact, fixed, program = source) {
  const file = join(work, "quote.ts");
  writeFileSync(file, program + flags + (compact ? "const COMPACT_ERRORS=true;\n" : "") + (fixed ? "const SBPF_V3_FIXED=true;\n" : ""));
  const built = build(file, work, programAddress, { sbpf: "v3" });
  assert.equal(built.manifest.directV3?.status, "direct");
  const svm = new LiteSVM();
  svm.addProgramFromFile(programAddress, built.soPath);
  svm.airdrop(owner.address, lamports(10000000000n));
  return { svm, idl: built.idl };
}
async function quote({ svm, idl }, args) {
  const tag = Buffer.from(idl.instructions[0].discriminator);
  const data = Buffer.alloc(tag.length + 32);
  tag.copy(data);
  args.forEach((v, i) => data.writeBigUInt64LE(v, tag.length + 8 * i));
  const tx = await pipe(
    createTransactionMessage({ version: 0 }),
    (msg) => setTransactionMessageFeePayerSigner(owner, msg),
    (msg) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(msg),
    (msg) => appendTransactionMessageInstructions([{ programAddress, accounts: [], data }], msg),
    (msg) => signTransactionMessageWithSigners(msg),
  );
  const meta = svm.sendTransaction(tx);

  svm.expireBlockhash();

  const failed = meta instanceof FailedTransactionMetadata;
  const result = failed ? meta.meta() : meta;
  const logs = result.logs().filter((line) => line.startsWith("Program log:"));
  const outcome = failed ? Number(String(meta.err()).match(/Custom\D*(\d+)/)?.[1]) : Buffer.from(result.returnData().data()).readBigUInt64LE();
  return { outcome, logs, cu: Number(result.computeUnitsConsumed()) };
}
async function extended() {
  seed = 5298312n;
  const pre = 'import {type u64,mulDiv,require} from "typehelm";\n';

  console.log("profile,operation,scale,rounds,cases");
  for (const compact of [false, true]) {
    const profile = compact ? "compact" : "checked";
    const share =
      pre +
      `export function quote(x:u64,y:u64,d:u64,mode:u64):u64 {
   require(d>0n,"denominator");
   require(x<=d,"balance");
   if (mode===0n) return mulDiv(x,y,d);
   require(y<=d,"taken");
   return mulDiv(x,d-y,d);
 }`;
    const q = compile(compact, true, share);
    for (let i = 0; i < 8192; i++) {
      // Mix full-width divisors with small values and limb boundaries.
      const d = [random(), random() >> 32n, random() | (1n << 63n), max, 1n << 32n, (1n << 32n) + 1n, random() >> 1n, random() >> 8n][i % 8] || 1n;
      const x = [random() % (d + 1n), d - 1n, d / 2n, d, 1n, random() % (d + 1n), random() % (d + 1n)][i % 7];
      const y = [random(), max, d, 1n, d - 1n, random() % (d + 1n)][i % 6];
      const m = BigInt((i >> 3) & 1),
        v = m ? y % (d + 1n) : y;
      assert.equal((await quote(q, [x, v, d, m])).outcome, (x * (m ? d - v : v)) / d, [x, v, d, m].join(","));
    }
    console.log([profile, "share", 0, 0, 8192].join(","));
    for (const [rounds, u] of [
      [3, 10n],
      [8, 100000n],
      [32, 1000000000n],
      [64, 1000000000n],
    ]) {
      const scale = u * u,
        mask = (1n << BigInt(rounds)) - 1n;
      const round = `if(k%2n===1n){p=mulDiv(p,b,${scale}n);} k=k/2n; if(k>0n){b=mulDiv(b,b,${scale}n);}`;
      const power =
        pre +
        `function pow(a:u64,n:u64):u64 {let p:u64=${scale}n;let b:u64=a;let k:u64=n;${round.repeat(rounds)}return p;}
 export function quote(x:u64,y:u64,d:u64,mode:u64):u64 {
   require(x<=${scale}n,"base");
   require(d<=${u}n,"rate");
   const v=pow(x,y);
   if(mode===0n)return v;
   if(mode===1n)return mulDiv(v,d,${scale}n);
   return mulDiv(d,v,${scale}n);
 }`;
      const c = compile(compact, true, power);
      for (let i = 0; i < 1024; i++) {
        const x = [random() % (scale + 1n), scale, scale - 1n, scale - (random() % u), 0n, 1n, random() % (scale + 1n)][i % 7];
        const y = [random(), max, 0n, 1n, 2n, 3n, random() >> 58n, random() >> 48n][i % 8],
          d = random() % (u + 1n),
          mode = BigInt(i % 3);
        // Round after each multiplication, including every square.
        let p = scale,
          b = x;
        for (let n = y & mask; n; n >>= 1n) {
          if (n & 1n) p = (p * b) / scale;
          b = (b * b) / scale;
        }
        const got = await quote(c, [x, y, d, mode]);
        assert.equal(got.outcome, mode ? (p * d) / scale : p, [x, y, d, mode].join(","));
      }
      console.log([profile, "power", scale, rounds, 1024].join(","));
    }
  }
}
async function compare() {
  console.log("profile,operation,code,calls,phase24_mean_cu,phase25_mean_cu,faster,tied,slower");
  for (const compact of [false, true]) {
    const baseline = compile(compact, false),
      direct = compile(compact, true);
    assert.deepEqual(baseline.idl, direct.idl);
    for (const mode of [0n, 1n, 2n, 3n, 4n]) {
      const groups = new Map();
      for (const [a, b, z] of cases) {
        const x = mode >= 3n ? a % (scale + 1n) : a;
        const y = mode >= 3n ? b % (scale + 1n) : b;
        const args = [x, y, z, mode],
          d = mode >= 2n ? scale : z;
        const value = d === 0n ? 0n : (x * (mode === 4n ? x : y) + (mode === 1n ? d - 1n : 0n)) / d;
        const code = d === 0n ? 5101 : value > max ? 5100 : 0;
        const old = await quote(baseline, args),
          current = await quote(direct, args);
        assert.equal(current.outcome, code || value, args.join(","));
        assert.equal(current.outcome, old.outcome, args.join(","));
        assert.deepEqual(current.logs, old.logs);
        const row = groups.get(code) ?? [0, 0, 0, 0, 0, 0];
        row[0]++;
        row[1] += old.cu;
        row[2] += current.cu;
        row[4 + Math.sign(current.cu - old.cu)]++;
        groups.set(code, row);
      }
      for (const [code, [n, oldCU, newCU, ...counts]] of groups)
        console.log(
          [
            compact ? "compact" : "checked",
            ["floor", "ceil", "decimal", "bounded", "square"][Number(mode)],
            code,
            n,
            (oldCU / n).toFixed(4),
            (newCU / n).toFixed(4),
            ...counts,
          ].join(","),
        );
    }
  }
}
try {
  if (process.argv.includes("--extended")) await extended();
  else await compare();
} finally {
  rmSync(work, { recursive: true, force: true });
}
