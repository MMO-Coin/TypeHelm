#!/usr/bin/env bash
# Reproduce the XP demo only. Leave the user's default compiler and Solana installation alone.
set -euo pipefail
cd "$(dirname "$0")/../demo"
: "${TYPEHELM_V3_LLVM:?Set TYPEHELM_V3_LLVM to the v1.56 llvm directory as described in demo/README.md}"
llvm=$(realpath "$TYPEHELM_V3_LLVM")
sdk=$(node --input-type=module -e 'import {findToolchain} from "../dist/compiler/toolchain.js"; console.log(findToolchain().sdk)')
"$llvm/bin/clang" --version | grep -F c0bfc71a0f44171b31cf0c0025cc6eecbb40d4b4 >/dev/null
node ../dist/bin.js build --toolchain-strict
flags=(-Werror -Wframe-larger-than=4096 -O2 -std=c17 -target sbf -mcpu=v3 -Xclang -target-feature -Xclang +static-syscalls -fno-builtin -ffunction-sections)
"$llvm/bin/clang" "${flags[@]}" -Wno-parentheses-equality -Wno-tautological-compare -fdata-sections -DSOL_SBPFV3=1 \
  -isystem "$sdk/c/inc" -isystem "$llvm/lib/clang/20/include" -I "$llvm/sbpfv3/include" \
  -I ../runtime -I target/reward -c reward-v3.c -o target/reward.o
# v3 uses the fixed-frame arithmetic implementation. Both object files target v3.
"$llvm/bin/clang" "${flags[@]}" -DTS_SBPF_V0 -c ../runtime/typesol_builtins.c -o target/builtins.o
"$llvm/bin/ld.lld" --threads=1 -z notext -Bdynamic --no-undefined --gc-sections --strip-all \
  -T sbpf-v3.ld -e entrypoint -o target/reward-v3.so target/reward.o target/builtins.o
cmp target/reward/reward.json evidence/reward.json
node --input-type=module - <<'JS'
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const proof = JSON.parse(readFileSync("evidence/manifest.json", "utf8"));
const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
for (const [file, digest] of Object.entries(proof.inputs)) assert.equal(hash(file), digest, file);
assert.equal(hash("target/reward-v3.so"), proof.sha256);
console.log("Matched the XP demo binary", proof.sha256);
JS
