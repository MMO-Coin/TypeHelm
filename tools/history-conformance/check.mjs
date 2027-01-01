import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";
import { sample, treeId } from "../../packages/history/bench/qualificationDataset.mjs";
import { scope } from "../../packages/history/bench/measure.mjs";
import block from "../../packages/observer/examples/signed-block.json" with { type: "json" };
import { encodeCoverageManifest, computeManifestDigest } from "../../packages/history/dist/reconstructionApi.js";
import {
  validateManifest,
  resolveExpectedCoverage,
  createRecordIdentity,
  computeMerkleRoot,
  encodeHistoricalArchive,
  verifyHistoricalArchive,
} from "../../packages/history/dist/index.js";
const dir = process.env.CARGO_TARGET_DIR ?? fileURLToPath(new URL("./target", import.meta.url));
function rust(input, pin, mode = "signed") {
  const result = spawnSync(join(dir, "debug", "history-conformance" + (process.platform === "win32" ? ".exe" : "")), [mode, pin], {
    input,
    windowsHide: true,
    maxBuffer: 16 << 20,
  });
  if (result.error) throw result.error;
  return result;
}
async function encode(rows, compression, opts = { scope, treeId }) {
  const chunks = [];
  for await (const c of encodeHistoricalArchive(rows, { ...opts, compression })) chunks.push(c);
  return Buffer.concat(chunks);
}
const indexedRows = Array.from({ length: 67 }, (_, i) => sample(i));
const window = { ...scope, endSlotExclusive: 2n };
const manifest = validateManifest({
  schemaVersion: 1,
  scope: window,
  manifestRef: "conformance",
  expectedRecords: 67n,
  ranges: [
    {
      status: "available",
      startSlot: 1n,
      endSlotExclusive: 2n,
      evidenceRef: "sample",
      blocks: [
        {
          slot: 1n,
          blockHash: indexedRows[0].identity.blockHash,
          parentSlot: 0n,
          previousBlockhash: "1".repeat(32),
          expectedRecords: 67n,
          identities: indexedRows.map((r) => r.identity),
        },
      ],
    },
  ],
});
const wire = encodeCoverageManifest(manifest),
  size = Buffer.alloc(4);
size.writeUInt32LE(wire.length);
assert.equal(rust(wire, "", "manifest").stdout.toString(), await computeManifestDigest(manifest));
const sparse = indexedRows.filter((_, i) => i % 3 === 0);
const opts = { scope: window, treeId, coverage: resolveExpectedCoverage(manifest, () => true) };
const expected = await computeMerkleRoot(sparse, opts);
const source = Buffer.concat([size, wire, await encode(sparse, "prefix-rle", opts)]);
const indexed = rust(source, expected.hash, "indexed");
assert.equal(indexed.status, 0, indexed.stderr.toString());
assert.deepEqual(indexed.stdout, await encode(sparse, "none", opts));
assert.deepEqual((await verifyHistoricalArchive(indexed.stdout, expected, opts)).root, expected);
source[10] ^= 1;
assert.equal(rust(source, expected.hash, "indexed").status, 1);
const mixed = block.transactions.map(({ version, transaction }, i) => {
  const b = Buffer.from(transaction[0], "base64");
  const sig = version === 1 ? b.subarray(b.length - b[1] * 64, b.length - b[1] * 64 + 64) : b.subarray(1, 65);
  return {
    schemaVersion: 1,
    identity: createRecordIdentity({
      ...scope,
      slot: 10n,
      blockHash: block.blockhash,
      transactionIndex: i,
      transactionId: { transactionVersion: version, scheme: "ed25519", bytes: sig },
      instructionPath: [0],
    }),
    transactionBytes: b,
  };
});
const multi = rust(await encode(mixed, "prefix-rle"), (await computeMerkleRoot(mixed, { scope, treeId })).hash);
assert.equal(multi.status, 0, multi.stderr.toString());
assert.deepEqual(multi.stdout, await encode(mixed, "none"));
for (const count of [1, 3, 7, 64, 1025]) {
  const rows = Array.from({ length: count }, (_, i) => sample(i)),
    opts = { scope, treeId };
  const root = await computeMerkleRoot(rows, opts);
  const packed = await encode(rows, "prefix-rle"),
    raw = await encode(rows, "none");
  const x = rust(packed, root.hash);
  assert.equal(x.status, 0, x.stderr.toString());
  assert.deepEqual(x.stdout, raw);
  const generated = rust(Buffer.alloc(0), String(count), "fixture");
  assert.equal(generated.status, 0, generated.stderr.toString());
  assert.deepEqual(generated.stdout, raw);
  assert.deepEqual((await verifyHistoricalArchive(generated.stdout, root, opts)).root, root);
  assert.deepEqual((await verifyHistoricalArchive(x.stdout, root, opts)).root, root);
  assert.deepEqual(rust(x.stdout, root.hash).stdout, raw);
  assert.equal(rust(packed, "0".repeat(64)).status, 1);
  rows[0].transactionBytes[rows[0].transactionBytes.length - 1] ^= 1;
  const changed = await encode(rows, "none"),
    newPin = (await computeMerkleRoot(rows, opts)).hash;
  assert.equal(rust(changed, newPin, "archive").status, 0);
  assert.equal(rust(changed, newPin).status, 1);
}
console.log("TypeScript and Rust agree on raw and prefix-RLE archives, roots, order and signature checks.");
