import { getAddressDecoder } from "@solana/kit";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ProofContext } from "../src/proofs/types.js";
import { parseProof, rootFor, standard } from "./proof-f1.js";

export const fixture: {
  marketId: string;
  checkpointSequence: string;
  policyVersion: number;
  vectors: { depth: number; metadataBytes: number; proofBytes: number; sha256: string; proofBase64?: string }[];
} = JSON.parse(readFileSync(new URL("./fixtures/transactions/proof-f2.json", import.meta.url), "utf8"));

export const selectors = {
  marketId: BigInt(fixture.marketId),
  checkpointSequence: BigInt(fixture.checkpointSequence),
  policyVersion: fixture.policyVersion,
};
export const compactStandard = Buffer.from(fixture.vectors.find((v) => v.depth === 23)!.proofBase64!, "base64");

// Assemble the reference bytes independently of the SDK using Node's LE writers.
export function reference(depth: number, metadataBytes: number) {
  const tag = (name: string) =>
    createHash("sha256")
      .update("F1-test:" + name)
      .digest();
  const path = Buffer.alloc(8 + metadataBytes + 32 * depth);
  path.writeUInt32LE(metadataBytes, 0);
  path.fill(0x6d, 4, 4 + metadataBytes);
  path.writeUInt32LE(depth, 4 + metadataBytes);
  for (let i = 0; i < depth; i++) tag("sibling:" + i).copy(path, 8 + metadataBytes + i * 32);
  return {
    complete: Buffer.concat([tag("network"), tag("market"), tag("checkpoint"), path]),
    compact: Buffer.concat([Buffer.from("0102030405060708090a0b0c0d0e0f1011121314", "hex"), path]),
  };
}

export const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));

/** Independent expected values and a synthetic finalized market evidence snapshot. */
export function context(): ProofContext {
  const { network, market, checkpoint } = parseProof(Buffer.from(standard));
  const root = rootFor(key(1));
  const treeId = Buffer.alloc(32, 7);
  return {
    expected: {
      ...selectors,
      network: Buffer.from(network),
      treeId: Buffer.from(treeId),
      root: Buffer.from(root),
      programAddress: key(100),
      recordAddress: key(2),
    },
    slot: 150n,
    records: [
      {
        ...selectors,
        address: key(2),
        owner: key(100),
        domain: "market-evidence",
        network,
        market,
        checkpoint,
        root,
        treeId,
        treeVersion: 1,
        depth: 23,
        status: "finalized",
        validFromSlot: 100n,
        validUntilSlot: 200n,
      },
    ],
  };
}
