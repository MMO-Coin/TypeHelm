import type { Address } from "@solana/kit";
import { decodeCompleteProof } from "../src/proofs/encoding.js";
import { hashBinaryProofLeaf, hashF1Leaf } from "../src/proofs/hashing.js";
import { encodeBinaryMetadata } from "../src/proofs/metadata.js";
import type { MetadataProfile } from "../src/proofs/types.js";
import { context, key, reference, selectors } from "./proof-f2.js";
import { planningInput } from "./proof-planning.js";

// Adjacent leaves have different beneficiaries, share eight lower siblings and all fourteen market siblings.
export async function checkpointPair(profile: MetadataProfile = "utf8", first = key(1), second = key(2), programAddress = key(100)) {
  const base = decodeCompleteProof(reference(23, 32).complete);
  const scope = { ...selectors, treeVersion: 1 as const, treeId: context().expected.treeId, programAddress };
  const observation = (authority: Address, n: number) => {
    const metadata =
      profile === "utf8"
        ? Buffer.alloc(32, n + 64)
        : encodeBinaryMetadata({ version: 1, sourceId: 2n, observationSequence: BigInt(n), observedSlot: 135n, payload: Buffer.of(255, n) });
    const fields = { ...base, metadata };
    const leaf = profile === "utf8" ? hashF1Leaf(authority, fields) : hashBinaryProofLeaf(authority, fields, scope);
    return { fields, leaf, authority };
  };
  const a = observation(first, 1);
  const b = observation(second, 2);
  const make = (own: typeof a, other: typeof b) =>
    planningInput(0, profile, { ...own.fields, siblings: [other.leaf, ...base.siblings.slice(1)] }, own.authority, programAddress);
  return Promise.all([make(a, b), make(b, a)]);
}

export type CheckpointInput = Awaited<ReturnType<typeof planningInput>>;

export function observationOnly<T extends CheckpointInput>(input: T) {
  const { claim } = input;
  return { ...input, claim: { ...claim, proof: { ...claim.proof, siblings: claim.proof.siblings.slice(0, 9) } } };
}
