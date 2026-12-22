// Replay the same inputs with the fold, entry and scale profiles.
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

const small = process.argv.includes("--small");
const checkCosts = process.argv.includes("--check");
const work = mkdtempSync(join(tmpdir(), "typehelm-finance-"));
const programAddress = JSON.parse(readFileSync("demo/typehelm.json", "utf8")).programs.reward.address;
const owner = await generateKeyPairSigner();
const max = (1n << 64n) - 1n;

const source = `import {type u64,mulDiv,mulDivCeil,require} from "typehelm";
export function quote(x:u64,y:u64,d:u64,mode:u64,c:u64):u64 {
  if(mode===0n)return mulDiv(x,y,d);
  if(mode===1n)return mulDivCeil(x,y,d);
  require(x>0n && x<=d,"invalid share");
  if(mode===2n)return mulDiv(x,y,d);
  require(d>0n,"empty pool");
  require(c<=d,"invalid reserve");
  if(mode===3n){
    let a=0n;
    let b=0n;
    a=mulDiv(x,y,d);
    b=mulDiv(x,(d-c),d);
    if(a>b)return a-b;
    return b-a;
  }
  let k=mulDiv(x,y,d);
  if(c>0n && k>c)k=c;
  if(k>0n){
    require(y>0n,"empty supply");
    return mulDivCeil(k,d,y);
  }
  return 0n;
}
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
const SBPF_V3_FIXED=true;
const SBPF_V3_POOL=true;
const SBPF_V3_DIV=true;
const SBPF_V3_CLAIM=true;
const SBPF_V3_OPS=true;
`;
const base = 1n << 32n;
let seed = 220022n;
function random() {
  seed = (seed * 6364136223846793005n + 1442695040888963407n) & max;
  return seed;
}
function compile(compact, phase) {
  const file = join(work, "quote.ts");
  const flags =
    "const SBPF_V3_SETTLE=true;\n" +
    "const SBPF_V3_PACK=true;\n" +
    "const SBPF_V3_TRIM=true;\n" +
    (phase >= 33 ? "const SBPF_V3_GUARD=true;const SBPF_V3_SIGNER_FIRST=true;\n" : "") +
    (phase >= 34 ? "const SBPF_V3_BLEND=true;\n" : "") +
    (phase >= 35 ? "const SBPF_V3_TUNE=true;\n" : "") +
    (phase >= 36 ? "const SBPF_V3_FOLD=true;\n" : "") +
    (phase >= 37 ? "const SBPF_V3_ENTRY=true;\n" : "") +
    (phase >= 38 ? "const SBPF_V3_SCALE=true;\n" : "") +
    (small ? "const SBPF_V3_SMALL=true;\n" : "");
  writeFileSync(file, source + (compact ? "const COMPACT_ERRORS=true;\n" : "") + flags);
  const built = build(file, work, programAddress, { sbpf: "v3" });
  assert.equal(built.manifest.directV3?.status, "direct");
  const svm = new LiteSVM();
  svm.addProgramFromFile(programAddress, built.soPath);
  svm.airdrop(owner.address, lamports(10000000000n));
  return { svm, idl: built.idl };
}
async function quote({ svm, idl }, args) {
  const tag = Buffer.from(idl.instructions[0].discriminator);
  const data = Buffer.alloc(tag.length + 40);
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
function positiveShares() {
  const cases = new Map();
  // Probe both sides of the word boundary, exact products and wide products.
  for (const [key, d] of [
    ["small", base - 1n],
    ["word", base],
    ["large", max],
    ["mixed", 0n],
  ]) {
    const rows = [];
    while (rows.length < 1024) {
      const supply = d || random() || 1n;
      const share = [1n, supply, (random() % supply) + 1n, (random() % supply) + 1n][rows.length % 4];
      const balance = rows.length % 7 === 0 ? 0n : random();
      rows.push([share, balance, supply, (share * balance) / supply]);
    }
    cases.set(key, rows);
  }

  return cases;
}

// Pick cases by the first quotient digit. The divisor already has its
// top bit set, so the BigInt estimate uses the same normalized inputs.
function correctionsFor(mode) {
  const cases = new Map(["one", "carry", "two", "oversized"].map((n) => [n, []]));

  for (let i = 0; i < 1000000 && [...cases.values()].some((a) => a.length < 1024); i++) {
    const d = random() | (1n << 63n);
    const x = i % 4 === 0 ? d - 1n : random(),
      y = i % 4 === 0 ? max : random();
    const v = x * y + (mode === 1n ? d - 1n : 0n),
      high = v >> 64n,
      top = d >> 32n;
    if (high >= d || high < top) continue;
    const estimate = high / top,
      exact = (v / d) >> 32n,
      corrections = estimate - exact;
    if (corrections === 0n) continue;
    assert(corrections <= 2n);
    const carry = high - exact * top >= base;
    const key = estimate >= base ? "oversized" : corrections === 2n ? "two" : carry ? "carry" : "one";
    const rows = cases.get(key);
    if (rows.length < 1024) rows.push([x, y, d, v / d]);
  }

  return cases;
}
function poolCases(mode) {
  const cases = new Map();
  for (const bits of [32n, 42n, 63n, 64n]) {
    const rows = [];
    while (rows.length < 1024) {
      const edge = 1n << bits;
      const d = [edge - 1n, edge & max, (edge + 1n) & max, random() & (edge - 1n)][rows.length % 4] || max;
      const x = (random() % d) + 1n;
      const y = random();
      const c = random() % d;
      const q = (x * y) / d;
      const second = (x * (d - c)) / d;
      const k = c > 0n && q > c ? c : q;
      const answer = mode === 3n ? (q > second ? q - second : second - q) : k ? (k * d + y - 1n) / y : 0n;
      rows.push([x, y, d, answer, c]);
    }
    cases.set("bits" + bits, rows);
  }
  return cases;
}
try {
  console.log(`profile,operation,case,calls,phase36_cu,phase37_cu,phase38_cu,slower_than_36,faster,tied,slower`);
  for (const compact of [false, true]) {
    const baseProfile = compile(compact, 36),
      old = compile(compact, 37),
      current = compile(compact, 38);
    assert.deepEqual(baseProfile.idl, current.idl);
    assert.deepEqual(old.idl, current.idl);
    seed = 220022n;
    for (const mode of [0n, 1n, 2n, 3n, 4n]) {
      const cases = mode > 2n ? poolCases(mode) : mode === 2n ? positiveShares() : correctionsFor(mode);
      for (const [key, rows] of cases) {
        assert.equal(rows.length, 1024, key);
        const totals = [0, 0, 0];
        let slowerThan36 = 0,
          faster = 0,
          tied = 0,
          slower = 0;
        for (const [x, y, d, answer, c = 0n] of rows) {
          const args = [x, y, d, mode, c],
            baseline = await quote(baseProfile, args),
            a = await quote(old, args),
            b = await quote(current, args);
          assert.equal(baseline.outcome, answer);
          assert.deepEqual(baseline.logs, b.logs);
          totals[0] += baseline.cu;
          totals[1] += a.cu;
          totals[2] += b.cu;
          if (b.cu > baseline.cu) slowerThan36++;
          assert.equal(a.outcome, answer);
          assert.equal(b.outcome, answer);
          assert.deepEqual(a.logs, b.logs);
          if (checkCosts) {
            // Keep both division baselines as ceilings for floor and ceil.
            const limit = mode < 2n ? Math.min(baseline.cu, a.cu) : a.cu;
            assert(b.cu <= limit, `mode ${mode}, ${key}, inputs ${args.join(",")}: ${b.cu} CU exceeds ${limit}`);
          }
          if (a.cu > b.cu) faster++;
          else if (a.cu === b.cu) tied++;
          else slower++;
        }
        console.log(
          [
            compact ? "compact" : "checked",
            ["floor", "ceil", "share", "receipt", "deposit"][Number(mode)],
            key,
            rows.length,
            ...totals.map((total) => total / rows.length),
            slowerThan36,
            faster,
            tied,
            slower,
          ].join(","),
        );
      }
    }
  }
} finally {
  rmSync(work, { force: true, recursive: true });
}
