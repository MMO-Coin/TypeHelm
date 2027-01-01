import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { scope, hash } from "./measure.mjs";
import { createRecordIdentity, encodeHistoricalRecord } from "../dist/index.js";
import { header, footer } from "../dist/archive.js";
import { storedFrame, prefixLimit } from "../dist/compression.js";
import { treeContext } from "../dist/frontier.js";
export const width = 1024,
  treeId = "qualification-v1";
export const sha = (data) => createHash("sha256").update(data).digest("hex");
const H = (...fields) => sha(JSON.stringify(fields));
export const context = await treeContext(treeId, scope, null);
// Public deterministic fixture seed. Never sign network transactions with it.
const key = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, 43)]),
  format: "der",
  type: "pkcs8",
});
const prefix = Buffer.concat([
  Buffer.of(1, 0, 1, 2),
  createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32),
  Buffer.alloc(31),
  Buffer.of(2),
  Buffer.alloc(32, 5),
  Buffer.of(1, 1, 1, 0, 4),
]);
export function sample(i) {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(i);
  const message = Buffer.concat([prefix, data]),
    signature = sign(null, message, key),
    slot = 1 + Math.floor(i / width);
  const identity = createRecordIdentity({
    ...scope,
    slot: BigInt(slot),
    blockHash: hash(slot + 10),
    transactionIndex: i % width,
    instructionPath: [0],
    transactionId: { transactionVersion: "legacy", scheme: "ed25519", bytes: signature },
  });
  return { schemaVersion: 1, identity, transactionBytes: Buffer.concat([Buffer.of(1), signature, message]) };
}
// A complete page is a power-of-two subtree. Only the last page may be partial.
export function frontier() {
  const peaks = [];
  function append(hash, height = 0) {
    while (peaks[height]) {
      hash = H("THMR/1/node", peaks[height], hash);
      peaks[height++] = null;
    }
    peaks[height] = hash;
  }
  return {
    peaks,
    add(i, bytes) {
      append(H("THMR/1/leaf", String(i), null, sha(bytes)));
    },
    merge(nodes) {
      for (let i = nodes.length - 1; i >= 0; i--) if (nodes[i]) append(nodes[i], i);
    },
    root(count) {
      const top = peaks.filter(Boolean).reduce((right, left) => (right ? H("THMR/1/node", left, right) : left), null);
      return {
        schemaVersion: 1,
        algorithm: "sha256",
        treeId,
        contextHash: context.contextHash,
        leafCount: String(count),
        hash: H("THMR/1/root", context.contextHash, String(count), top),
      };
    },
  };
}
export function dataset(part, count) {
  const local = frontier(),
    global = frontier(),
    start = part * width,
    n = Math.min(width, count - start),
    codec = part % 2;
  const chunks = [header(context.bytes, codec)];
  let previous = new Uint8Array(),
    raw = 0;
  for (let i = 0; i < n; i++) {
    const bytes = encodeHistoricalRecord(sample(start + i));
    raw += bytes.length;
    local.add(i, bytes);
    global.add(start + i, bytes);
    const frame = storedFrame(bytes, previous, codec === 1, 64);
    chunks.push(frame.length, frame.payload);
    previous = bytes.subarray(0, prefixLimit);
  }
  const root = local.root(n);
  chunks.push(footer({ ...root, leafCount: BigInt(n) }));
  const bytes = Buffer.concat(chunks);
  return { bytes, meta: { part, raw, root, peaks: global.peaks, sha256: sha(bytes), bytes: bytes.length } };
}
