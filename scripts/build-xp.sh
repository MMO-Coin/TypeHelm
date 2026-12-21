#!/usr/bin/env bash
# Reproduce the XP demo only. Leave the user's default compiler and Solana installation alone.
set -euo pipefail
cd "$(dirname "$0")/../demo"
if [[ $# == 0 ]]; then
  node ../dist/bin.js build --sbpf v3 --toolchain-strict
elif [[ $# == 1 && $1 == --docker ]]; then
  # The demo entry lives outside demo/. Give Docker a read-only copy of just
  # the program and its public configuration instead of mounting the repository.
  node --input-type=module - <<'JS'
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "typehelm-xp-"));
try {
  const config = JSON.parse(readFileSync("typehelm.json", "utf8"));
  const reward = config.programs.reward;
  copyFileSync(reward.path, join(dir, "reward.ts"));
  reward.path = "reward.ts";
  config.out = resolve("target");
  writeFileSync(join(dir, "typehelm.json"), JSON.stringify(config));
  execFileSync(process.execPath, [resolve("../dist/bin.js"), "build", "--sbpf", "v3", "--docker"], { cwd: dir, stdio: "inherit" });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
JS
else
  echo "Usage: bash scripts/build-xp.sh [--docker]" >&2
  exit 2
fi
cmp target/reward/reward.json evidence/reward.json
# Reproduce the deployed ELF with the last compatible compiler in isolation.
# The checkout's compiler has a different ABI for wide arithmetic helpers.
previous=$(mktemp -d)
trap 'rm -rf -- "$previous"' EXIT
git -C .. archive 223427fb911657a65973367cfb0b5b93e416db22 \
  src lib runtime docker LICENSE NOTICE package.json tsconfig.json demo playground scripts/build-xp.sh |
  tar -x -C "$previous"
ln -s "$(realpath ../node_modules)" "$previous/node_modules"
(
  cd "$previous"
  node node_modules/typescript/bin/tsc -p tsconfig.json
  bash scripts/build-xp.sh "$@"
)
cmp target/reward/reward.c "$previous/demo/target/reward/reward.c"
cp "$previous/demo/target/reward-v3.so" target/reward-v3.so
node --input-type=module - <<'JS'
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const proof = JSON.parse(readFileSync("evidence/manifest.json", "utf8"));
const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
// Verify the corrected compiler separately from the original deployment.
const current = JSON.parse(readFileSync("evidence/rebuild-v3.json", "utf8"));
assert.equal(current.address, proof.address);
const rebuilt = {
  ...proof.inputs,
  "../runtime/typesol_builtins.c": current.builtinsSha256,
  "../runtime/typesol_rt.h": current.runtimeSha256,
};
for (const [file, digest] of Object.entries(rebuilt)) assert.equal(hash(file), digest, file);
assert.equal(hash("target/reward-v3.so"), proof.sha256);
assert.equal(hash("target/reward/reward.so"), current.sha256);
console.log("Matched the corrected XP binary", hash("target/reward/reward.so"));
JS
