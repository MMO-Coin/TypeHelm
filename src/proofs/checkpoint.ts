import { sha256 } from "@noble/hashes/sha2.js";
import {
  AccountRole,
  address,
  bytesEqual,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { TransactionCompatibilityError } from "../transactions/errors.js";
import { proofAccounts, proofInstruction, type ProofClaim } from "./claims.js";
import { requireHeader, requireTag, resolveProofContext } from "./context.js";
import { copyPath, encodeCompactHeader, encodeCompleteProof } from "./encoding.js";
import { ProofError } from "./errors.js";
import { computeProofRoot, hashBinaryProofLeaf, hashF1Leaf } from "./hashing.js";
import { isU64 } from "./metadata.js";
import { le64 } from "./temporary.js";
import type { MetadataProfile, ProofContextRecord } from "./types.js";

export const CHECKPOINT_SPACE = 120;
export const OBSERVATION_DEPTH = 9;
export const MARKET_DEPTH = 14;
const depth = OBSERVATION_DEPTH + MARKET_DEPTH;
const text = new TextEncoder();
const keys = getAddressEncoder();
const system = address("11111111111111111111111111111111");
const discriminator = sha256(text.encode("account:SharedCheckpoint")).subarray(0, 8);

export interface CheckpointPublication {
  readonly programAddress: Address;
  readonly rentLamports: bigint;
  readonly maxRentLamports: bigint;
}

/** A confirmed snapshot fetched on the same pinned cluster as the claim evidence. */
export interface CheckpointAccount {
  readonly address: Address;
  readonly programAddress: Address;
  readonly executable: boolean;
  readonly data: ReadonlyUint8Array;
  readonly slot: bigint;
}

function mismatch(field: string): never {
  throw new ProofError("CONTEXT_MISMATCH", "Checkpoint mismatch for " + field);
}

function sharedScope(record: ProofContextRecord, profile: MetadataProfile) {
  return sha256(
    Uint8Array.from([
      ...text.encode("proof-checkpoint-9-v1"),
      ...keys.encode(record.owner),
      ...record.root,
      ...record.network,
      ...record.market,
      ...record.checkpoint,
      record.treeVersion,
      record.depth,
      ...encodeCompactHeader(record),
      ...record.treeId,
      profile === "utf8" ? 0 : 1,
      ...le64(record.validFromSlot),
      ...le64(record.validUntilSlot),
    ]),
  );
}

async function checkpointAddress(programAddress: Address, scope: Uint8Array, subtree: Uint8Array) {
  return (await getProgramDerivedAddress({ programAddress, seeds: [text.encode("checkpoint"), scope, subtree] }))[0];
}

async function readCheckpoint(programAddress: Address, account: CheckpointAccount | null) {
  if (!account) throw new ProofError("CONTEXT_UNAVAILABLE", "Checkpoint account unavailable");
  const { data, slot, address } = account;
  if (
    account.programAddress !== programAddress ||
    account.executable !== false ||
    !isU64(slot) ||
    !(data instanceof Uint8Array) ||
    data.length !== CHECKPOINT_SPACE ||
    !bytesEqual(data.subarray(0, 8), discriminator)
  )
    mismatch("account");
  const scope = data.slice(8, 40);
  const subtree = data.slice(40, 72);
  const funder = getAddressDecoder().decode(data.subarray(72, 104));
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const createdAtSlot = view.getBigUint64(104, true);
  const validUntilSlot = view.getBigUint64(112, true);
  if (createdAtSlot > slot || createdAtSlot >= validUntilSlot) mismatch("creation slot");
  if (address !== (await checkpointAddress(programAddress, scope, subtree))) mismatch("PDA");
  return { scope, subtree, funder, createdAtSlot, validUntilSlot, address, slot };
}

export async function closeCheckpointInstruction(programAddress: Address, account: CheckpointAccount, caller: Address) {
  const observed = await readCheckpoint(programAddress, structuredClone(account));
  if (observed.slot < observed.validUntilSlot) mismatch("active lifetime");
  return proofInstruction(
    programAddress,
    [
      { address: caller, role: AccountRole.READONLY_SIGNER },
      { address: observed.address, role: AccountRole.WRITABLE },
      { address: observed.funder, role: AccountRole.WRITABLE },
    ],
    "close_checkpoint",
    new Uint8Array(),
  );
}

export type CheckpointOperation =
  { readonly kind: "publish"; readonly options: CheckpointPublication } | { readonly kind: "claim"; readonly account: CheckpointAccount | null };

/** A short path is meaningful only here. F1/F2 still check the full depth on every direct route. */
async function checkpointPath(claim: ProofClaim) {
  if (claim.verifier !== "evidence" || claim.claimed !== false) mismatch("live unclaimed evidence");
  const { programAddress, authority, context, profile } = claim;
  if ((claim.inputFormat !== undefined && claim.inputFormat !== "F1" && claim.inputFormat !== "F2") || (profile !== "utf8" && profile !== "binary-v1"))
    throw new ProofError("INVALID_PROOF_FORMAT", "Unsupported checkpoint input");
  const snapshot = resolveProofContext(context, depth);
  if (claim.inputFormat === "F2") requireHeader(claim.proof, snapshot);
  else {
    requireTag("network", claim.proof.network, snapshot.network);
    requireTag("market", claim.proof.market, snapshot.market);
    requireTag("checkpoint", claim.proof.checkpoint, snapshot.checkpoint);
  }
  const { siblings, metadata } = copyPath(claim.proof, profile);
  if (siblings.length !== depth && siblings.length !== OBSERVATION_DEPTH) mismatch("path depth");
  const { network, market, checkpoint } = snapshot;
  const fields = { network, market, checkpoint, metadata };
  const leaf = profile === "utf8" ? hashF1Leaf(authority, fields) : hashBinaryProofLeaf(authority, fields, { ...snapshot, programAddress });
  const lower = siblings.slice(0, OBSERVATION_DEPTH);
  const upper = siblings.slice(OBSERVATION_DEPTH);
  const subtree = computeProofRoot(leaf, lower);
  if (upper.length) requireTag("market path", computeProofRoot(subtree, upper), snapshot.root);
  const { record, accounts } = await proofAccounts(programAddress, authority, snapshot);
  const scope = sharedScope(snapshot, profile);
  return { record, accounts, scope, subtree, upper, lower, fields, snapshot, profile, context };
}

/** Locate a candidate from the lower path alone. Fetch and authenticate it before claiming. */
export async function getCheckpointAddress(claim: ProofClaim) {
  const { programAddress } = claim;
  const { scope, subtree } = await checkpointPath(structuredClone(claim));
  return checkpointAddress(programAddress, scope, subtree);
}

async function authenticate(path: Awaited<ReturnType<typeof checkpointPath>>, programAddress: Address, account: CheckpointAccount | null) {
  const observed = await readCheckpoint(programAddress, account);
  const { snapshot, context, scope, subtree } = path;
  if (observed.slot < context.slot || observed.createdAtSlot < snapshot.validFromSlot || observed.validUntilSlot !== snapshot.validUntilSlot)
    mismatch("validity window");
  requireTag("checkpoint scope", observed.scope, scope);
  requireTag("subtree", observed.subtree, subtree);
  return observed;
}

/** Inspect the original proof scope even after expiry. Only a live checkpoint can be claimed. */
export async function inspectCheckpoint(claim: ProofClaim, account: CheckpointAccount) {
  const copy = structuredClone(account);
  return authenticate(await checkpointPath(claim), claim.programAddress, copy);
}

export async function checkpointInstruction(claim: ProofClaim, funder: Address, operation: CheckpointOperation) {
  const { programAddress } = claim;
  const path = await checkpointPath(claim);
  const { record, accounts, scope, subtree, upper, lower, fields, snapshot, profile, context } = path;
  const { validUntilSlot } = snapshot;
  const common = { record, evidence: snapshot.address, validUntilSlot };
  if (operation.kind === "publish") {
    if (upper.length !== MARKET_DEPTH) mismatch("publication requires a full path");
    const { rentLamports, maxRentLamports } = operation.options;
    if (operation.options.programAddress !== programAddress) mismatch("publisher program");
    if (!isU64(rentLamports) || rentLamports === 0n || !isU64(maxRentLamports) || rentLamports > maxRentLamports)
      throw new TransactionCompatibilityError("FEE_CAP_EXCEEDED", "Invalid or over-budget checkpoint rent", { field: "maxRentLamports" });
    const cache = await checkpointAddress(programAddress, scope, subtree);
    const args = new Uint8Array(76 + 32 * MARKET_DEPTH);
    args.set(scope);
    args.set(subtree, 32);
    args.set(le64(maxRentLamports), 64);
    new DataView(args.buffer).setUint32(72, MARKET_DEPTH, true);
    upper.forEach((hash, i) => args.set(hash, 76 + i * 32));
    const instruction = proofInstruction(
      programAddress,
      [
        accounts[0],
        { ...accounts[1], role: AccountRole.READONLY },
        accounts[2],
        { address: funder, role: AccountRole.WRITABLE_SIGNER },
        { address: cache, role: AccountRole.WRITABLE },
        { address: system, role: AccountRole.READONLY },
      ],
      "publish_checkpoint",
      args,
    );
    return { ...common, cache, instruction, minContextSlot: context.slot, rentLamports };
  }
  const observed = await authenticate(path, programAddress, operation.account);
  if (observed.slot >= validUntilSlot) mismatch("validity window");
  const cache = observed.address;
  // The cached instruction sends the two length-prefixed fields without the three full tags.
  const args = encodeCompleteProof({ ...fields, siblings: lower }, profile).subarray(96);
  const instruction = proofInstruction(
    programAddress,
    [...accounts, { address: cache, role: AccountRole.READONLY }, ...(claim.extraAccounts ?? [])],
    "claim_with_checkpoint",
    args,
  );
  return { ...common, cache, instruction, minContextSlot: observed.slot, rentLamports: 0n };
}
