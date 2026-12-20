#!/usr/bin/env bash
# Reproduce the XP demo only. Leave the user's default compiler and Solana installation alone.
set -euo pipefail
cd "$(dirname "$0")/../demo"
node ../dist/bin.js build --sbpf v3 --toolchain-strict
cmp target/reward/reward.json evidence/reward.json
# Preserve the original demo output path for existing scripts.
cp target/reward/reward.so target/reward-v3.so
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
