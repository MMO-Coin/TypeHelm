// Run from the repo root after pnpm build. The only output on stdout is CSV.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiteSVM } from "litesvm";
import { build } from "../../dist/compiler/index.js";

const work = mkdtempSync(join(tmpdir(), "typehelm-corpus-"));
const entries = Object.keys(JSON.parse(readFileSync("test/golden/typesol-0.51.0.json", "utf8")).programs);
const id = JSON.parse(readFileSync("demo/typehelm.json", "utf8")).programs.reward.address;
const checked = "\nconst OPTIMIZE_CU = true;\n";
const math = process.argv.includes("--math-v3");
const fast = process.argv.includes("--fast-v3");
const scale = process.argv.includes("--scale-v3");
const entry = scale || process.argv.includes("--entry-v3");
const fold = entry || process.argv.includes("--fold-v3");
const tune = fold || process.argv.includes("--tune-v3");
const blend = tune || process.argv.includes("--blend-v3");
const guard = blend || process.argv.includes("--guard-v3");
const trim = guard || process.argv.includes("--trim-v3");
const pack = trim || process.argv.includes("--pack-v3");
const settle = pack || process.argv.includes("--settle-v3");
const ops = settle || process.argv.includes("--ops-v3");
const claim = ops || process.argv.includes("--claim-v3");
const div = claim || process.argv.includes("--div-v3");
const pool = div || process.argv.includes("--pool-v3");
const fixed = pool || process.argv.includes("--fixed-v3");
const abi = fixed || process.argv.includes("--abi-v3");
const reduce = abi || process.argv.includes("--reduce-v3");
const decode = reduce || process.argv.includes("--decode-v3");
const dispatch = decode || process.argv.includes("--dispatch-v3");
const fusion = dispatch || process.argv.includes("--fusion-v3");
const finance = fusion || process.argv.includes("--finance-v3");
const flow = finance || process.argv.includes("--flow-v3");
const direct = flow || process.argv.includes("--direct-v3");
const native = direct || process.argv.includes("--native-v3");
assert(
  [
    fast,
    math,
    scale,
    process.argv.includes("--entry-v3"),
    process.argv.includes("--fold-v3"),
    process.argv.includes("--tune-v3"),
    process.argv.includes("--blend-v3"),
    process.argv.includes("--guard-v3"),
    process.argv.includes("--trim-v3"),
    process.argv.includes("--pack-v3"),
    process.argv.includes("--settle-v3"),
    process.argv.includes("--ops-v3"),
    process.argv.includes("--claim-v3"),
    process.argv.includes("--div-v3"),
    process.argv.includes("--pool-v3"),
    process.argv.includes("--fixed-v3"),
    process.argv.includes("--abi-v3"),
    process.argv.includes("--reduce-v3"),
    process.argv.includes("--decode-v3"),
    process.argv.includes("--dispatch-v3"),
    process.argv.includes("--fusion-v3"),
    process.argv.includes("--finance-v3"),
    process.argv.includes("--flow-v3"),
    process.argv.includes("--direct-v3"),
    process.argv.includes("--native-v3"),
  ].filter(Boolean).length <= 1,
  "Select a single backend",
);
const backend =
  (fast || math || native ? "const SBPF_V3_FAST = true;\n" : "") +
  (math || native ? "const SBPF_V3_MATH = true;\n" : "") +
  (native ? "const SBPF_V3_NATIVE = true;\n" : "") +
  (direct ? "const SBPF_V3_DIRECT = true;\n" : "") +
  (flow ? "const SBPF_V3_FLOW = true;\n" : "") +
  (finance ? "const SBPF_V3_FINANCE = true;\n" : "") +
  (fusion ? "const SBPF_V3_FUSION = true;\n" : "") +
  (dispatch ? "const SBPF_V3_DISPATCH = true;\n" : "") +
  (decode ? "const SBPF_V3_DECODE = true;\n" : "") +
  (reduce ? "const SBPF_V3_REDUCE = true;\n" : "") +
  (abi ? "const SBPF_V3_ABI = true;\n" : "") +
  (fixed ? "const SBPF_V3_FIXED = true;\n" : "") +
  (pool ? "const SBPF_V3_POOL = true;\n" : "") +
  (div ? "const SBPF_V3_DIV = true;\n" : "") +
  (claim ? "const SBPF_V3_CLAIM = true;\n" : "") +
  (ops ? "const SBPF_V3_OPS = true;\n" : "") +
  (settle ? "const SBPF_V3_SETTLE = true;\n" : "") +
  (pack ? "const SBPF_V3_PACK = true;\n" : "") +
  (trim ? "const SBPF_V3_TRIM = true;\n" : "") +
  (guard ? "const SBPF_V3_GUARD = true;\nconst SBPF_V3_SIGNER_FIRST = true;\n" : "") +
  (blend ? "const SBPF_V3_BLEND = true;\n" : "") +
  (tune ? "const SBPF_V3_TUNE = true;\n" : "") +
  (fold ? "const SBPF_V3_FOLD = true;\n" : "") +
  (entry ? "const SBPF_V3_ENTRY = true;\n" : "") +
  (scale ? "const SBPF_V3_SCALE = true;\n" : "");
const flags = ["", checked + backend, checked + "const COMPACT_ERRORS = true;\n" + backend];
let failures = 0;
try {
  const tar = join(work, "sources.tar");
  execFileSync("git", ["archive", "--output", tar, "HEAD", "examples", "showcase/mainnet", "showcase/program-examples"]);
  execFileSync("tar", ["-xf", tar, "-C", work]);
  console.log("program,default_bytes,checked_bytes,compact_bytes");
  for (const entry of entries) {
    const source = join(work, entry);
    const input = readFileSync(source, "utf8");
    const sizes = [];
    let expected;
    for (const [index, flag] of flags.entries()) {
      writeFileSync(source, input + flag);
      try {
        const result = build(source, join(work, "output"), id, { sbpf: "v3" });
        if (native && index) {
          const report = result.manifest.nativeV3;
          assert(report, "Missing native backend report");
          if (direct) assert(result.manifest.directV3, "Missing lowering report");
          console.error(JSON.stringify({ entry, index, ...report, lowering: result.manifest.directV3?.status }));
        }
        if (index === 0) expected = result.idl;
        else assert.deepEqual(result.idl, expected, "IDL changed");
        const svm = new LiteSVM();
        svm.addProgramFromFile(id, result.soPath);
        assert(svm.getAccount(id).exists);
        sizes.push(statSync(result.soPath).size);
      } catch (error) {
        console.error(entry, index, error.message);
        failures++;
        sizes.push("failed");
      }
    }
    writeFileSync(source, input);
    console.log([entry, ...sizes].join(","));
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
assert.equal(failures, 0, "Some corpus builds failed");
