import { AccountRole, getAddressEncoder, getProgramDerivedAddress, type Address } from "@solana/kit";
import { decodeCompleteProof } from "../src/proofs/encoding.js";
import { computeProofRoot, hashBinaryProofLeaf, hashF1Leaf } from "../src/proofs/hashing.js";
import type { CompleteProof, MetadataProfile } from "../src/proofs/types.js";
import { getTransactionLimits, type TransactionCapabilities, type TransactionVersion } from "../src/transactions.js";
import { standard } from "./proof-f1.js";
import { context, key, selectors } from "./proof-f2.js";

export const genesis = key(99);
export function capabilities(version: TransactionVersion, overrides: Partial<TransactionCapabilities> = {}): TransactionCapabilities {
  return {
    version,
    limits: getTransactionLimits(version),
    genesisHash: genesis,
    sdk: "supported",
    cluster: "supported",
    wallets: [],
    rpc: { simulate: "supported", submit: "supported", confirm: "supported", read: "unknown" },
    ...overrides,
  };
}

export async function planningInput(
  extra = 5,
  profile: MetadataProfile = "utf8",
  proof: CompleteProof = decodeCompleteProof(standard),
  authority = key(1),
  programAddress = key(100),
) {
  const derive = async (label: string, address: Address) =>
    (await getProgramDerivedAddress({ programAddress, seeds: [Buffer.from(label), getAddressEncoder().encode(address)] }))[0];
  const record = await derive("f1", authority);
  const address = await derive("market-evidence", record);
  const base = context();
  const scope = { ...selectors, treeVersion: 1 as const, treeId: base.expected.treeId, programAddress };
  const leaf = profile === "utf8" ? hashF1Leaf(authority, proof) : hashBinaryProofLeaf(authority, proof, scope);
  const root = computeProofRoot(leaf, proof.siblings);
  const expected = { ...base.expected, programAddress, recordAddress: address, root };
  const snapshot = { ...base.records[0], address, owner: programAddress, root, depth: proof.siblings.length };
  return {
    expectedGenesisHash: genesis,
    feePayer: authority,
    localSigners: [authority],
    claim: {
      verifier: "evidence" as const,
      claimed: false,
      authority,
      programAddress,
      profile,
      proof,
      context: { expected, records: [snapshot], slot: 150n },
      extraAccounts: Array.from({ length: extra }, (_, i) => ({ address: key(i + 10), role: AccountRole.READONLY })),
    },
    v0: { capabilities: capabilities(0) },
    v1: { capabilities: capabilities(1), computeUnitLimit: 400000, loadedAccountsDataSizeLimit: 8000000 },
  };
}
