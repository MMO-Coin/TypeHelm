import assert from "node:assert/strict";
// Validate a single 16-bit segment before handing untrusted bytes to a codec.
export function decode(R, bytes, valid = 65536) {
  assert(Number.isInteger(valid) && valid >= 0 && valid <= 65536 && bytes instanceof Uint8Array && bytes.length >= 8 && bytes.length <= 131083);
  const b = Buffer.from(bytes),
    tag = b.readUInt32LE(),
    run = tag === 12347;
  assert(run || tag === 12346);
  const n = run ? 1 : b.readUInt32LE(4);
  assert(n <= 1);
  if (!n) assert.equal(b.length, 8);
  else {
    const at = run ? 5 : 8,
      count = b.readUInt16LE(at + 2) + 1;
    assert(b.readUInt16LE(at) === 0 && count <= valid);
    let last = -1,
      seen = 0;
    const take = (lo, len) => {
      assert(lo > last && lo + len <= valid);
      last = lo + len - 1;
      seen += len;
    };
    if (run) {
      assert.equal(b[4], 1);
      const runs = b.readUInt16LE(9);
      assert.equal(b.length, 11 + 4 * runs);
      for (let i = 11; i < b.length; i += 4) take(b.readUInt16LE(i), 1 + b.readUInt16LE(i + 2));
    } else {
      assert.equal(b.readUInt32LE(12), 16);
      if (count <= 4096) {
        assert.equal(b.length, 16 + count * 2);
        for (let i = 16; i < b.length; i += 2) take(b.readUInt16LE(i), 1);
      } else {
        assert.equal(b.length, 8208);
        for (let i = 0; i < 65536; i++) if (b[16 + (i >> 3)] & (1 << (i % 8))) take(i, 1);
      }
    }
    assert.equal(seen, count);
  }
  return R.deserialize(b, true);
}
export async function load(kind) {
  if (kind === "packed") return (await import("../../../packages/history/dist/bitmap.js")).PackedBitmap;
  if (kind === "native") return (await import("roaring")).default.RoaringBitmap32;
  const lib = (await import("roaring-wasm")).default;
  await lib.roaringLibraryInitialize();
  return lib.RoaringBitmap32;
}
