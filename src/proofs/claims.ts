import { sha256 } from "@noble/hashes/sha2.js";
import {
  AccountRole,
  getAddressEncoder,
  getProgramDerivedAddress,
  type AccountMeta,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { compactProof, reconstructCompleteProof } from "./compact.js";
import { requireTag, resolveProofContext } from "./context.js";
import { encodeCompactProof, encodeCompleteProof } from "./encoding.js";
import { ProofError } from "./errors.js";
import { computeProofRoot, hashBinaryProofLeaf, hashF1Leaf } from "./hashing.js";
import type { CompactProof, CompleteProof, MetadataProfile, ProofContext, ProofFormat } from "./types.js";

type Source = { readonly inputFormat?: "F1"; readonly proof: CompleteProof } | { readonly inputFormat: "F2"; readonly proof: CompactProof };

export type ProofClaim = {
  readonly programAddress: Address;
  readonly authority: Address;
  readonly claimed: boolean;
  readonly extraAccounts?: readonly AccountMeta[];
} & (
  | { readonly verifier: "f1"; readonly root: ReadonlyUint8Array; readonly profile?: "utf8"; readonly inputFormat?: "F1"; readonly proof: CompleteProof }
  | ({ readonly verifier: "evidence"; readonly context: ProofContext; readonly profile: MetadataProfile } & Source)
);

const text = new TextEncoder();
const encoder = getAddressEncoder();

async function derive(programAddress: Address, label: string, address: Address) {
  return (await getProgramDerivedAddress({ programAddress, seeds: [text.encode(label), encoder.encode(address)] }))[0];
}

export function proofInstruction(programAddress: Address, accounts: AccountMeta[], name: string, bytes: Uint8Array): Instruction {
  const data = new Uint8Array(8 + bytes.length);
  data.set(sha256(text.encode("global:" + name)).subarray(0, 8));
  data.set(bytes, 8);
  return { programAddress, accounts, data };
}

export async function proofAccounts(programAddress: Address, authority: Address, evidence?: { owner: Address; address: Address }) {
  const record = await derive(programAddress, "f1", authority);
  const accounts: AccountMeta[] = [
    { address: authority, role: AccountRole.READONLY_SIGNER },
    { address: record, role: AccountRole.WRITABLE },
  ];
  if (evidence) {
    const address = await derive(programAddress, "market-evidence", record);
    if (evidence.owner !== programAddress || evidence.address !== address) throw new ProofError("CONTEXT_MISMATCH", "Wrong verifier or evidence PDA");
    accounts.push({ address, role: AccountRole.READONLY });
  }
  return { record, accounts };
}

/** Rebuild the exact test verifier ABI. A rejected context is never a reason to switch programs. */
export async function proofInstructions(claim: ProofClaim) {
  const { programAddress, authority, verifier, inputFormat = "F1", profile = "utf8" } = claim;
  if (claim.claimed !== false) throw new ProofError("CONTEXT_MISMATCH", "Expected an unclaimed record");
  if (
    (verifier !== "f1" && verifier !== "evidence") ||
    (inputFormat !== "F1" && inputFormat !== "F2") ||
    (verifier === "f1" && (inputFormat !== "F1" || profile !== "utf8")) ||
    (verifier === "evidence" && !claim.profile)
  )
    throw new ProofError("INVALID_PROOF_FORMAT", "Unsupported verifier or proof profile");
  const full = claim.inputFormat === "F2" ? reconstructCompleteProof(claim.proof, claim.context, profile) : claim.proof;
  const bytes = encodeCompleteProof(full, profile);
  const evidence = claim.verifier === "evidence" ? resolveProofContext(claim.context, full.siblings.length) : undefined;
  const compact = claim.verifier === "evidence" ? encodeCompactProof(compactProof(full, claim.context, profile), profile) : undefined;
  const leaf = profile === "binary-v1" && evidence ? hashBinaryProofLeaf(authority, full, { ...evidence, programAddress }) : hashF1Leaf(authority, full);
  requireTag("Merkle root", computeProofRoot(leaf, full.siblings), claim.verifier === "f1" ? claim.root : claim.context.expected.root);

  const { record, accounts } = await proofAccounts(programAddress, authority, evidence);
  accounts.push(...(claim.extraAccounts ?? []));
  const suffix = profile === "binary-v1" ? "_binary" : "";
  const instructions: Partial<Record<ProofFormat, Instruction>> = { F1: proofInstruction(programAddress, accounts, "claim" + suffix, bytes) };
  if (compact) instructions.F2 = proofInstruction(programAddress, accounts, "claim_compact" + suffix, compact);
  return { instructions, record, evidence: evidence?.address, contextRecord: evidence, validUntilSlot: evidence?.validUntilSlot, leaf };
}
