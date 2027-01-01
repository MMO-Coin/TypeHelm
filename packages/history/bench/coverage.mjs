import assert from "node:assert/strict";
import { resolveExpectedCoverage, validateManifest, assertWithinLimit } from "../dist/index.js";
import { hash, meter, scope } from "./measure.mjs";

const mode = process.argv[2] ?? "smoke";
assert(["smoke", "matrix", "sweep"].includes(mode), "Expected smoke, sweep or matrix");
assert(process.argv.length <= 3 || (process.argv.length === 4 && process.argv[3] === "--details"), "Unexpected coverage argument");
const metrics = meter("coverage");
const blocks = 10000,
  windowSize = 500;
const patterns = ["continuous", "scattered", "mixed", "fragmented"];
const percentages = [1, 5, 10, 25, 50, 75, 90];

// Use equal-size count-only blocks. Shuffle exactly the requested number
// of gaps with an integer PRNG so every run has the same cardinality.
function gaps(pattern, percent) {
  const mask = new Uint8Array(blocks);
  const target = (blocks * percent) / 100;
  if (pattern === "fragmented") {
    for (let i = 0; i < blocks; i++) mask[i] = Math.floor(((i + 1) * percent) / 100) - Math.floor((i * percent) / 100);
  } else {
    mask.fill(1, 0, target);
    if (pattern !== "continuous") {
      let seed = 0x51e77;
      const lo = pattern === "mixed" ? target / 2 : 0;
      for (let i = blocks - 1; i > lo; i--) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const j = lo + Math.floor(((i - lo + 1) * seed) / 2 ** 32);
        [mask[i], mask[j]] = [mask[j], mask[i]];
      }
    }
  }
  return mask;
}

function run(positions, partitions, pattern, percent, visit) {
  const start = performance.now();
  const mask = gaps(pattern, percent);
  const perBlock = BigInt(positions / blocks);
  const width = blocks / partitions;
  let missing = 0n,
    total = 0n,
    manifests = 0,
    serializedBytes = 0,
    peakWindowBytes = 0;
  for (let partition = 0; partition < partitions; partition++) {
    const stop = (partition + 1) * width;
    const base = total;
    for (let first = partition * width; first < stop; first += windowSize) {
      const end = Math.min(stop, first + windowSize);
      const ranges = [];
      for (let i = first; i < end; i++) {
        const slot = BigInt(i + 1);
        const status = mask[i] ? "missing" : "available";
        if (ranges.at(-1)?.status !== status) ranges.push({ status, startSlot: slot, evidenceRef: "synthetic", blocks: [] });
        const range = ranges.at(-1);
        range.endSlotExclusive = slot + 1n;
        range.blocks.push({ slot, parentSlot: slot - 1n, blockHash: hash(i + 11), previousBlockhash: hash(i + 10), expectedRecords: perBlock });
      }
      assertWithinLimit("maxIntervals", end - first);
      const snapshot = {
        schemaVersion: 1,
        scope: { ...scope, startSlot: BigInt(first + 1), endSlotExclusive: BigInt(end + 1) },
        ranges,
        manifestRef: "window-" + first,
        expectedRecords: perBlock * BigInt(end - first),
      };
      const size = Buffer.byteLength(JSON.stringify(snapshot, (_, v) => (typeof v === "bigint" ? String(v) : v)));
      serializedBytes += size;
      peakWindowBytes = Math.max(peakWindowBytes, size);
      const manifest = validateManifest(snapshot);
      const coverage = resolveExpectedCoverage(manifest, (m) => m === manifest);
      assert.equal(coverage.status, "known");
      assert.equal(coverage.positions.length, end - first);
      let expectedMissing = 0n;
      for (let i = first; i < end; i++) {
        const row = coverage.positions[i - first];
        const offset = BigInt(i - first) * perBlock;
        assert.equal(row.slot, BigInt(i + 1));
        assert.equal(row.startPosition, offset);
        assert.equal(row.endPositionExclusive, offset + perBlock);
        assert.equal(row.status, mask[i] ? "missing" : "available");
        if (mask[i]) expectedMissing += perBlock;
      }
      assert.equal(coverage.missingRecords, expectedMissing);
      if (visit) visit(Number(total), coverage.positions);
      total += coverage.expectedRecords;
      missing += coverage.missingRecords;
      manifests++;
    }
    assert.equal(total - base, BigInt(positions / partitions));
  }
  assert.equal(total, BigInt(positions));
  assert.equal(missing, (total * BigInt(percent)) / 100n);
  metrics.sample();
  return {
    positions,
    partitions,
    pattern,
    percent,
    missing: Number(missing),
    manifests,
    serializedBytes,
    peakWindowBytes,
    elapsedMs: Math.round(performance.now() - start),
  };
}

// A benchmark-only consumer expands the SDK's intervals one page at a
// time. Independently check every bit, including the final partial page.
function sweep() {
  const span = 65536;
  const page = new Uint8Array(span / 8);
  let checked = 0,
    missing = 0,
    pages = 0,
    used = 0;
  function flush() {
    for (let i = 0; i < used; i++) {
      const bit = (page[i >>> 3] >>> (i & 7)) & 1;
      const expected = Math.floor(checked / 30000) % 4 === 3 ? 1 : 0;
      if (bit !== expected) throw new Error("Wrong coverage at position " + checked);
      missing += bit;
      checked++;
    }
    pages++;
    used = 0;
    page.fill(0);
  }
  const result = run(300000000, 1, "fragmented", 25, (base, rows) => {
    for (const row of rows) {
      assert.equal(checked + used, base + Number(row.startPosition));
      const bit = row.status === "missing" ? 1 : 0;
      const length = Number(row.endPositionExclusive - row.startPosition);
      for (let i = 0; i < length; i++) {
        page[used >>> 3] |= bit << (used & 7);
        if (++used === span) flush();
      }
    }
    metrics.sample();
  });
  if (used) flush();
  assert.equal(checked, result.positions);
  assert.equal(missing, result.missing);
  assert.equal(pages, Math.ceil(checked / span));
  metrics.finish({ checked, missing, pages, pageBytes: page.length, serializedBytes: result.serializedBytes });
}

function matrix() {
  const sizes = mode === "matrix" ? [1, 5, 10, 50, 100, 300] : [300];
  const partitionCounts = mode === "matrix" ? [1, 10, 100, 1000, 10000] : [10];
  let cases = 0,
    totalManifests = 0,
    minCaseBytes = Infinity,
    maxCaseBytes = 0,
    maxWindowBytes = 0;
  for (const scale of sizes) {
    for (const partitions of partitionCounts) {
      for (const pattern of patterns) {
        for (const percent of mode === "matrix" ? percentages : [1, 50, 90]) {
          const result = run(scale * 1000000, partitions, pattern, percent);
          totalManifests += result.manifests;
          maxWindowBytes = Math.max(maxWindowBytes, result.peakWindowBytes);
          minCaseBytes = Math.min(minCaseBytes, result.serializedBytes);
          maxCaseBytes = Math.max(maxCaseBytes, result.serializedBytes);
          cases++;
          if (process.argv.includes("--details")) console.log(JSON.stringify(result));
        }
      }
      if (mode === "matrix") console.error("Checked", scale + "M positions across", partitions, "partitions");
    }
  }
  assert.equal(cases, mode === "matrix" ? 840 : 12);
  metrics.finish({
    cases,
    blocksPerCase: blocks,
    checkedBlocks: cases * blocks,
    totalManifests,
    maxWindowBytes,
    minCaseBytes,
    maxCaseBytes,
    sizesMillions: sizes,
    partitionCounts,
  });
}
if (mode === "sweep") sweep();
else matrix();
