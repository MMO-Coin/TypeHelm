import { readFileSync } from "node:fs";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { getAddressEncoder, type Address } from "@solana/kit";

interface Vector {
  depth: number;
  metadataBytes: number;
  proofBytes: number;
  sha256: string;
  proofBase64?: string;
}

export const fixture: {
  discriminator: number[];
  vectors: Vector[];
  standardWire: { accounts: number; signers: number; v0: number; v1: number }[];
} = JSON.parse(readFileSync(new URL("./fixtures/transactions/proof-f1.json", import.meta.url), "utf8"));
export const standard = Buffer.from(fixture.vectors.find((v) => v.depth === 23)!.proofBase64!, "base64");

// Independent root for the synthetic path used by both execution environments.
export function rootFor(authority: Address, doubleHash = true) {
  const { network, market, checkpoint, metadata, siblings } = parseProof(standard);
  const hash = (...parts: Uint8Array[]) => Buffer.from(keccak_256(Buffer.concat(parts)));
  const key = Buffer.from(getAddressEncoder().encode(authority));
  const inner = hash(Buffer.from("F1-test"), Buffer.of(1), key, network, market, checkpoint, metadata);
  let node = doubleHash ? hash(inner) : inner;
  for (const sibling of siblings) node = Buffer.compare(node, sibling) < 0 ? hash(node, sibling) : hash(sibling, node);
  return node;
}

// Independent parser for the test envelope. Check both bounds before slicing any variable-size fields.
export function parseProof(bytes: Buffer) {
  if (bytes.length < 104) throw new Error("truncated header");
  const size = bytes.readUInt32LE(96);
  if (size < 32 || size > 4096 || bytes.length < 104 + size) throw new Error("invalid metadata length");
  const depth = bytes.readUInt32LE(100 + size);
  if (depth < 1 || depth > 64 || bytes.length !== 104 + size + 32 * depth) throw new Error("invalid proof length");
  const start = 104 + size;
  return {
    network: bytes.subarray(0, 32),
    market: bytes.subarray(32, 64),
    checkpoint: bytes.subarray(64, 96),
    metadata: bytes.subarray(100, 100 + size),
    siblings: Array.from({ length: depth }, (_, i) => bytes.subarray(start + 32 * i, start + 32 * (i + 1))),
  };
}
