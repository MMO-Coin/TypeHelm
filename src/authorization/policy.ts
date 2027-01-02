import { sha256 } from "@noble/hashes/sha2.js";
import {
  getAddressEncoder,
  getBase58Encoder,
  getProgramDerivedAddress,
  getU64Encoder,
  isAddress,
  isBlockhash,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { isU64 } from "../proofs/metadata.js";
import { ApprovalError, type ApprovalOperation, type ApprovalPolicy } from "./types.js";

export const profiles = Object.freeze({
  development: Object.freeze({ tag: 0, members: 5, threshold: 3 }),
  governance: Object.freeze({ tag: 1, members: 9, threshold: 5 }),
  council: Object.freeze({ tag: 2, members: 3, threshold: 2 }),
});

export const text = new TextEncoder();
export const key = (value: Address) => getAddressEncoder().encode(value);
export const le = (value: bigint) => getU64Encoder().encode(value);
export function bytes(...parts: ReadonlyUint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export async function derive(programAddress: Address, label: string, ...seeds: ReadonlyUint8Array[]) {
  return (await getProgramDerivedAddress({ programAddress, seeds: [text.encode(label), ...seeds] }))[0];
}

export function checkAddress(value: unknown): value is Address {
  return typeof value === "string" && isAddress(value);
}

export function encodePolicy(policy: ApprovalPolicy) {
  const invalid = () => new ApprovalError("INVALID_POLICY", "Invalid approval policy");
  if (!policy || typeof policy.profile !== "string" || !Object.hasOwn(profiles, policy.profile)) throw invalid();
  const profile = profiles[policy.profile];
  const { programAddress, admin, members, genesisHash, version, authorityGeneration, delaySlots } = policy;
  if (
    !checkAddress(programAddress) ||
    !checkAddress(admin) ||
    typeof genesisHash !== "string" ||
    !isBlockhash(genesisHash) ||
    !Array.isArray(members) ||
    members.length !== profile.members ||
    new Set(members).size !== profile.members ||
    !Array.from(members).every(checkAddress) ||
    !isU64(version) ||
    !isU64(authorityGeneration) ||
    !isU64(delaySlots) ||
    (policy.profile === "governance" && delaySlots === 0n)
  )
    throw invalid();
  const payload = bytes(
    getBase58Encoder().encode(genesisHash),
    Uint8Array.of(profile.tag),
    le(version),
    le(authorityGeneration),
    le(BigInt(profile.threshold)),
    le(delaySlots),
    Uint8Array.of(members.length, 0, 0, 0),
    ...members.map(key),
  );
  const binding = sha256(bytes(text.encode("typehelm:policy:v1"), key(programAddress), key(admin), payload));
  return { profile, payload, binding };
}

export function encodeOperation(policy: ApprovalPolicy, op: ApprovalOperation) {
  if (
    !op ||
    !isU64(op.nonce) ||
    !isU64(op.expiresAtSlot) ||
    op.expiresAtSlot <= policy.delaySlots ||
    !checkAddress(op.beneficiary) ||
    !isU64(op.amount) ||
    (policy.profile === "council" ? op.action !== "pause" || op.amount !== 0n : op.action !== "credit" || op.amount === 0n)
  )
    throw new ApprovalError("INVALID_OPERATION", "Operation is outside the approval policy");
  return bytes(le(op.nonce), le(op.expiresAtSlot), Uint8Array.of(op.action === "pause" ? 1 : 0), key(op.beneficiary), le(op.amount));
}
