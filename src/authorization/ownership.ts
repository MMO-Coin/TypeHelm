import { sha256 } from "@noble/hashes/sha2.js";
import {
  AccountRole,
  address,
  bytesEqual,
  fixDecoderSize,
  getAddressDecoder,
  getArrayDecoder,
  getBase16Decoder,
  getBase16Encoder,
  getBase58Encoder,
  getBytesDecoder,
  getStructDecoder,
  getU8Decoder,
  getU32Decoder,
  getU64Decoder,
  isBlockhash,
  type AccountMeta,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { proofAccounts, proofInstructions, type ProofClaim } from "../proofs/claims.js";
import { isU64 } from "../proofs/metadata.js";
import type { ProofFormat } from "../proofs/types.js";
import { bytes, checkAddress, derive, key, le, profiles, text } from "./policy.js";
import type { ApprovalAccount } from "./types.js";

export type OwnershipPolicy =
  | { readonly profile: "standard" }
  | { readonly profile: "protected"; readonly guardian: Address; readonly delaySlots: bigint }
  | { readonly profile: "institutional"; readonly members: readonly Address[]; readonly delaySlots: bigint };

export interface OwnershipConfig {
  readonly programAddress: Address;
  readonly genesisHash: string;
  readonly origin: Address;
  readonly policyVersion: bigint;
  readonly policy: OwnershipPolicy;
}

export interface PendingMigration {
  readonly destination: Address;
  readonly expiresAtSlot: bigint;
  readonly readyAtSlot: bigint | null;
  readonly reviewers: readonly Address[];
  readonly status: "review" | "delayed" | "ready" | "expired";
}

export interface OwnershipState extends OwnershipConfig {
  readonly address: Address;
  readonly positionAddress: Address;
  readonly binding: string;
  readonly authority: Address;
  readonly generation: bigint;
  readonly sequence: bigint;
  readonly slot: bigint;
  readonly pending: PendingMigration | null;
}

export class OwnershipError extends Error {
  readonly name = "OwnershipError";
  constructor(
    readonly code:
      | "INVALID_OWNERSHIP_POLICY"
      | "INVALID_OWNERSHIP_RECORD"
      | "INVALID_MIGRATION"
      | "MIGRATION_PENDING"
      | "UNAUTHORIZED_MIGRATION"
      | "INVALID_ENTITLEMENT"
      | "INVALID_DEBIT",
  ) {
    super(code);
  }
}

const pubkey = getAddressDecoder(),
  u64 = getU64Decoder(),
  u8 = getU8Decoder();
const roster = getStructDecoder([
  ["length", getU32Decoder()],
  ["items", getArrayDecoder(pubkey, { size: 9 })],
]);
const layout = getStructDecoder([
  ["origin", pubkey],
  ["authority", pubkey],
  ["binding", fixDecoderSize(getBytesDecoder(), 32)],
  ["generation", u64],
  ["profile", u8],
  ["policyVersion", u64],
  ["guardian", pubkey],
  ["delay", u64],
  ["members", roster],
  ["sequence", u64],
  ["pending", u8],
  ["destination", pubkey],
  ["expiry", u64],
  ["readyAt", u64],
  ["votes", roster],
]);
const tag = (value: string) => sha256(text.encode(value)).subarray(0, 8);
export const signer = (address: Address): AccountMeta => ({ address, role: AccountRole.READONLY_SIGNER });
export const writable = (address: Address): AccountMeta => ({ address, role: AccountRole.WRITABLE });
export const scope = (s: OwnershipState) => bytes(getBase16Encoder().encode(s.binding), le(s.generation));
export function ownershipInstruction(programAddress: Address, name: string, accounts: AccountMeta[], data: ReadonlyUint8Array): Instruction {
  return { programAddress, accounts, data: bytes(tag("global:" + name), data) };
}

function invalid(): never {
  throw new OwnershipError("INVALID_OWNERSHIP_RECORD");
}

export function permittedDestination(policy: OwnershipPolicy, current: Address, destination: Address) {
  return (
    checkAddress(destination) &&
    destination !== current &&
    (policy.profile !== "protected" || destination !== policy.guardian) &&
    (policy.profile !== "institutional" || !policy.members.includes(destination))
  );
}

/** One immutable enrollment per original authority in this deployment. */
export async function createOwnership(input: OwnershipConfig) {
  const config = structuredClone(input);
  const { programAddress, genesisHash, origin, policyVersion, policy } = config;
  const fail = () => new OwnershipError("INVALID_OWNERSHIP_POLICY");
  if (
    !checkAddress(programAddress) ||
    !checkAddress(origin) ||
    typeof genesisHash !== "string" ||
    !isBlockhash(genesisHash) ||
    !isU64(policyVersion) ||
    !policy ||
    !["standard", "protected", "institutional"].includes(policy.profile)
  )
    throw fail();
  const profile = policy.profile === "standard" ? 0 : policy.profile === "protected" ? 1 : 2;
  const guardian = policy.profile === "protected" ? policy.guardian : origin;
  const delay = policy.profile === "standard" ? 0n : policy.delaySlots;
  const members = policy.profile === "institutional" ? policy.members : [];
  if (
    !checkAddress(guardian) ||
    (profile === 1 && guardian === origin) ||
    !isU64(delay) ||
    (profile !== 0 && delay === 0n) ||
    !Array.isArray(members) ||
    members.length !== (profile === 2 ? profiles.governance.members : 0) ||
    new Set(members).size !== members.length ||
    members.includes(origin) ||
    !Array.from(members).every(checkAddress)
  )
    throw fail();
  Object.freeze(members);
  Object.freeze(policy);
  const payload = bytes(
    getBase58Encoder().encode(genesisHash),
    Uint8Array.of(profile),
    le(policyVersion),
    le(delay),
    Uint8Array.of(members.length, 0, 0, 0),
    ...members.map(key),
  );
  const hash = sha256(bytes(text.encode("typehelm:ownership:v1"), key(programAddress), key(origin), key(guardian), payload));
  const binding = getBase16Decoder().decode(hash);
  const owner = await derive(programAddress, "ownership-v1", key(origin));
  const positionAddress = await derive(programAddress, "position-v1", key(owner));
  const { record: claimAddress } = await proofAccounts(programAddress, origin);
  const evidenceAddress = await derive(programAddress, "market-evidence", key(claimAddress));

  function enroll() {
    return ownershipInstruction(
      programAddress,
      "enroll_v1",
      [
        { address: origin, role: AccountRole.WRITABLE_SIGNER },
        signer(guardian),
        writable(owner),
        { address: address("11111111111111111111111111111111"), role: AccountRole.READONLY },
      ],
      payload,
    );
  }

  /** The caller authenticates the RPC source and supplies the observed genesis and slot. */
  function read(snapshot: ApprovalAccount & { readonly genesisHash: string; readonly slot: bigint }): OwnershipState {
    if (
      !snapshot ||
      snapshot.address !== owner ||
      snapshot.programAddress !== programAddress ||
      snapshot.genesisHash !== genesisHash ||
      !isU64(snapshot.slot) ||
      !(snapshot.data instanceof Uint8Array) ||
      snapshot.data.length !== 8 + layout.fixedSize ||
      !bytesEqual(snapshot.data.subarray(0, 8), tag("account:Ownership"))
    )
      invalid();
    const o = layout.decode(snapshot.data.subarray(8));
    if (
      o.origin !== origin ||
      !bytesEqual(o.binding, hash) ||
      o.profile !== profile ||
      o.policyVersion !== policyVersion ||
      o.delay !== delay ||
      o.guardian !== guardian ||
      o.members.length !== members.length ||
      members.some((m, i) => o.members.items[i] !== m) ||
      o.pending > 1 ||
      o.votes.length > members.length ||
      (o.generation === 0n && o.authority !== origin) ||
      (profile === 1 && o.authority === guardian) ||
      members.includes(o.authority)
    )
      invalid();
    let pending: PendingMigration | null = null;
    if (o.pending) {
      if (profile === 0 || o.sequence === 0n || !permittedDestination(policy, o.authority, o.destination) || o.expiry <= delay) invalid();
      const reviewers = Object.freeze(o.votes.items.slice(0, o.votes.length));
      if (new Set(reviewers).size !== reviewers.length || reviewers.some((m) => !members.includes(m))) invalid();
      const reached = profile === 1 || reviewers.length >= profiles.governance.threshold;
      if (reached ? o.readyAt < delay || o.readyAt >= o.expiry || o.readyAt - delay > snapshot.slot : o.readyAt !== 0n) invalid();
      pending = Object.freeze({
        destination: o.destination,
        expiresAtSlot: o.expiry,
        readyAtSlot: reached ? o.readyAt : null,
        reviewers,
        status: snapshot.slot >= o.expiry ? "expired" : !reached ? "review" : snapshot.slot < o.readyAt ? "delayed" : "ready",
      });
    } else if (o.destination !== origin || o.expiry !== 0n || o.readyAt !== 0n || o.votes.length !== 0) invalid();
    return Object.freeze({
      programAddress,
      genesisHash,
      origin,
      policyVersion,
      policy,
      address: owner,
      positionAddress,
      binding,
      authority: o.authority,
      generation: o.generation,
      sequence: o.sequence,
      slot: snapshot.slot,
      pending,
    });
  }
  return Object.freeze({ address: owner, positionAddress, claimAddress, evidenceAddress, binding, enroll, read });
}

export function debitInstruction(s: OwnershipState, nonce: bigint, amount: bigint) {
  if (!isU64(nonce) || !isU64(amount) || amount === 0n) throw new OwnershipError("INVALID_DEBIT");
  return ownershipInstruction(
    s.programAddress,
    "debit_v1",
    [signer(s.authority), { address: s.address, role: AccountRole.READONLY }, writable(s.positionAddress)],
    bytes(scope(s), le(nonce), le(amount)),
  );
}

/** Validate the historical proof against the original wallet before wrapping its unchanged payload. */
export async function historicalClaimInstruction(s: OwnershipState, input: Extract<ProofClaim, { verifier: "evidence" }>, format: ProofFormat) {
  const claim = structuredClone(input);
  if (
    claim.verifier !== "evidence" ||
    claim.authority !== s.origin ||
    claim.programAddress !== s.programAddress ||
    claim.extraAccounts?.length ||
    claim.context.slot !== s.slot ||
    (format !== "F1" && format !== "F2")
  )
    throw new OwnershipError("INVALID_ENTITLEMENT");
  const { instructions, record, evidence } = await proofInstructions(claim);
  const data = instructions[format]?.data;
  if (!data || !evidence) throw new OwnershipError("INVALID_ENTITLEMENT");
  return ownershipInstruction(
    s.programAddress,
    format === "F1" ? "redeem_v1" : "redeem_compact_v1",
    [signer(s.authority), { address: s.address, role: AccountRole.READONLY }, writable(record), { address: evidence, role: AccountRole.READONLY }],
    bytes(scope(s), data.subarray(8)),
  );
}
