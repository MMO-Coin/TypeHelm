import { zstd } from "../src/zstd.mjs";
import { dataset } from "../../../packages/history/bench/qualificationDataset.mjs";
import { wrapTransport, unwrapTransport } from "../../../packages/history/dist/transportEnvelope.js";
import assert from "node:assert/strict";
if (zstd) {
  const { bytes } = dataset(0, 1024);
  const limits = { maxInputBytes: 1 << 20, maxOutputBytes: 1 << 20, windowLog: 20, maxRatio: 64 };
  const start = performance.now(),
    packed = await wrapTransport(bytes, limits, zstd),
    encoded = performance.now();
  const raw = await unwrapTransport(packed, limits, zstd);
  assert.deepEqual(raw, bytes);
  console.log(JSON.stringify({ codec: "zstd", bytes: bytes.length, stored: packed.length, encodeMs: encoded - start, decodeMs: performance.now() - encoded }));
} else console.log("Zstd unavailable");
