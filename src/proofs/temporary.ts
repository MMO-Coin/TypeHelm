import { sha256 } from "@noble/hashes/sha2.js";
import {
  AccountRole,
  address,
  bytesEqual,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { TransactionCompatibilityError, type TransactionErrorCode } from "../transactions/errors.js";
import type { TransactionFeePlan } from "../transactions/fees.js";
import type { TransactionMessageRequest } from "../transactions/message.js";
import type { TransactionPreparationOptions } from "../transactions/prepare.js";
import type { ExactTransactionSize } from "../transactions/size.js";
import type { TransactionVersion } from "../transactions/types.js";
import { proofInstruction } from "./claims.js";
import { encodeCompactHeader } from "./encoding.js";
import type { MetadataProfile, ProofContextRecord } from "./types.js";
import { ProofError } from "./errors.js";
import { isU64 } from "./metadata.js";

/** 8 discriminator, 4 keys/hashes, 2 u64, total and vector lengths, then the F1 payload. */
export const PROOF_BUFFER_SPACE = 6408;
const system = address("11111111111111111111111111111111");
const utf8 = new TextEncoder();
const keys = getAddressEncoder();

export interface TemporaryProofOptions {
  /** Explicit qualification of the deployment that supports these instructions. */
  readonly programAddress: Address;
  readonly nonce: bigint;
  readonly expiresAtSlot: bigint;
  /** Rent exemption quote for the selected account layout. The instruction enforces maxRentLamports. */
  readonly rentLamports: bigint;
  readonly maxRentLamports: bigint;
  readonly maxTransactions: number;
  readonly maxTotalFeeLamports?: bigint;
  /** Quote for authority and fee payer alone when the final batch has more signers. */
  readonly stagingBaseFeeLamports?: bigint;
}

export interface TemporaryStep {
  readonly request: TransactionMessageRequest;
  readonly size: ExactTransactionSize;
  readonly fees: TransactionFeePlan;
  readonly preparation: TransactionPreparationOptions | null;
}
export interface ProofWrite extends TemporaryStep {
  readonly offset: number;
  readonly length: number;
}

export interface ProofSessionPlan {
  readonly version: TransactionVersion;
  readonly programAddress: Address;
  readonly authority: Address;
  readonly funder: Address;
  readonly nonce: bigint;
  readonly binding: ReadonlyUint8Array;
  readonly minContextSlot: bigint;
  readonly expiresAtSlot: bigint;
  readonly rentLamports: bigint;
  readonly totalFeeLamports: bigint | null;
  readonly transactionCount: number;
  readonly open: TemporaryStep;
  readonly writes: readonly ProofWrite[];
  readonly finish: TemporaryStep;
  /** An alternative to finish. Its fee is excluded from the success path. */
  readonly cancel: TemporaryStep;
}

export interface TemporaryProofPlan extends ProofSessionPlan {
  readonly buffer: Address;
  readonly digest: ReadonlyUint8Array;
  readonly proofBytes: number;
}

export type TemporaryFailure = { version: TransactionVersion; reason: TransactionErrorCode | "TRANSACTION_COUNT_EXCEEDED" };

/** The authority may cancel at any time. At expiry any signer may pay for cleanup.
 * Rebuild the transaction and get a fresh fee quote if the caller changes. */
export function cancelProofInstruction(session: Pick<TemporaryProofPlan, "programAddress" | "buffer" | "funder">, caller: Address): Instruction {
  return proofInstruction(
    session.programAddress,
    [
      { address: caller, role: AccountRole.READONLY_SIGNER },
      { address: session.buffer, role: AccountRole.WRITABLE },
      { address: session.funder, role: AccountRole.WRITABLE },
    ],
    "cancel_proof",
    new Uint8Array(),
  );
}

export function le64(value: bigint) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

export function validateSession(options: TemporaryProofOptions, full: Instruction, slot: bigint, snapshot: ProofContextRecord) {
  const { programAddress, nonce, expiresAtSlot, rentLamports, maxRentLamports, maxTransactions, maxTotalFeeLamports } = options;
  if (programAddress !== full.programAddress || !isU64(nonce) || !isU64(expiresAtSlot) || expiresAtSlot <= slot || expiresAtSlot > snapshot.validUntilSlot)
    throw new ProofError("CONTEXT_MISMATCH", "Wrong temporary verifier, nonce or expiration slot");
  if (!Number.isSafeInteger(maxTransactions) || maxTransactions < 3)
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIMIT", "A temporary proof requires at least three transactions");
  if (!isU64(rentLamports) || rentLamports === 0n || !isU64(maxRentLamports) || rentLamports > maxRentLamports)
    throw new TransactionCompatibilityError("FEE_CAP_EXCEEDED", "Invalid or over-budget proof account rent", { field: "maxRentLamports" });
  if (maxTotalFeeLamports !== undefined && !isU64(maxTotalFeeLamports))
    throw new TransactionCompatibilityError("INVALID_FEE_QUOTE", "Invalid total fee ceiling");
}
export function proofBinding(record: Address, snapshot: ProofContextRecord, profile: MetadataProfile) {
  return sha256(
    Uint8Array.from([
      ...utf8.encode("proof-buffer-v1"),
      ...keys.encode(record),
      ...keys.encode(snapshot.address),
      ...snapshot.root,
      ...snapshot.network,
      ...snapshot.market,
      ...snapshot.checkpoint,
      snapshot.treeVersion,
      snapshot.depth,
      ...encodeCompactHeader(snapshot),
      ...snapshot.treeId,
      profile === "utf8" ? 0 : 1,
      ...le64(snapshot.validFromSlot),
      ...le64(snapshot.validUntilSlot),
    ]),
  );
}
export function sessionFees(steps: readonly TemporaryStep[], maxTotalFeeLamports?: bigint) {
  let totalFeeLamports: bigint | null = 0n;
  for (const step of steps) {
    const fee = step.fees.transactionFeeLamports;
    if (fee === null) {
      totalFeeLamports = null;
      break;
    }
    totalFeeLamports += fee;
  }
  if (maxTotalFeeLamports !== undefined) {
    if (totalFeeLamports === null) throw new TransactionCompatibilityError("FEE_UNAVAILABLE", "Cannot enforce the upload fee cap without every quote");
    if (totalFeeLamports > maxTotalFeeLamports)
      throw new TransactionCompatibilityError("FEE_CAP_EXCEEDED", "Upload fees exceed the total cap", { field: "maxTotalFeeLamports" });
  }
  return totalFeeLamports;
}
export function requireStepFits(step: TemporaryStep) {
  if (!step.size.fits)
    throw new TransactionCompatibilityError("TRANSACTION_TOO_LARGE", "Temporary proof step exceeds the wire ceiling", {
      actual: step.size.wireBytes,
      allowed: step.size.maxWireBytes,
    });
}
export function largestChunk(limit: number, canFit: (n: number) => boolean) {
  let low = 0,
    high = limit;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (canFit(mid)) low = mid;
    else high = mid - 1;
  }
  if (!low) throw new TransactionCompatibilityError("TRANSACTION_TOO_LARGE", "No room for a proof byte");
  return low;
}
export async function buildTemporaryProof(
  options: TemporaryProofOptions,
  full: Instruction,
  funder: Address,
  slot: bigint,
  snapshot: ProofContextRecord,
  profile: MetadataProfile,
  quote: (ix: Instruction, finish: boolean) => TemporaryStep,
): Promise<TemporaryProofPlan | "TRANSACTION_COUNT_EXCEEDED"> {
  validateSession(options, full, slot, snapshot);
  const { programAddress, nonce, expiresAtSlot, rentLamports, maxRentLamports, maxTransactions, maxTotalFeeLamports } = options;
  const [signer, record, evidence, ...extra] = full.accounts!;
  const authority = signer.address;
  const proof = Uint8Array.from(full.data!.subarray(8));
  const digest = sha256(proof);
  const [buffer] = await getProgramDerivedAddress({ programAddress, seeds: [utf8.encode("proof"), keys.encode(authority), digest, le64(nonce)] });
  if (funder === buffer || extra.some((meta) => meta.address === buffer)) throw new ProofError("CONTEXT_MISMATCH", "Proof buffer address conflict");
  const writable = { address: buffer, role: AccountRole.WRITABLE };
  const refund = { address: funder, role: AccountRole.WRITABLE };
  const binding = proofBinding(record.address, snapshot, profile);
  const args = new Uint8Array(92);
  args.set(digest);
  args.set(le64(nonce), 32);
  new DataView(args.buffer).setUint32(40, proof.length, true);
  args.set(le64(expiresAtSlot), 44);
  args.set(le64(maxRentLamports), 52);
  args.set(binding, 60);
  const open = quote(
    proofInstruction(
      programAddress,
      [
        signer,
        { ...record, role: AccountRole.READONLY },
        evidence,
        { address: funder, role: AccountRole.WRITABLE_SIGNER },
        writable,
        { address: system, role: AccountRole.READONLY },
      ],
      "open_proof",
      args,
    ),
    false,
  );
  const finish = quote(proofInstruction(programAddress, [signer, record, evidence, writable, refund, ...extra], "finish_proof", new Uint8Array()), true);
  const cancel = quote(cancelProofInstruction({ programAddress, buffer, funder }, authority), false);
  requireStepFits(open);
  requireStepFits(finish);
  requireStepFits(cancel);
  function write(offset: number, length: number): ProofWrite {
    const args = new Uint8Array(8 + length);
    const view = new DataView(args.buffer);
    view.setUint32(0, offset, true);
    view.setUint32(4, length, true);
    args.set(proof.subarray(offset, offset + length), 8);
    const step = quote(proofInstruction(programAddress, [signer, writable], "write_proof", args), false);
    return { ...step, offset, length };
  }
  // Every write has identical account roles. Binary search includes v0 short-vector boundaries.
  const low = largestChunk(proof.length, (n) => write(0, n).size.fits);
  const transactionCount = 2 + Math.ceil(proof.length / low);
  if (transactionCount > maxTransactions) return "TRANSACTION_COUNT_EXCEEDED";
  const writes: ProofWrite[] = [];
  for (let offset = 0; offset < proof.length; offset += low) {
    const step = write(offset, Math.min(low, proof.length - offset));
    requireStepFits(step);
    writes.push(step);
  }
  const totalFeeLamports = sessionFees([open, ...writes, finish], maxTotalFeeLamports);
  return {
    version: open.size.version,
    programAddress,
    authority,
    funder,
    buffer,
    nonce,
    digest,
    binding,
    proofBytes: proof.length,
    minContextSlot: slot,
    expiresAtSlot,
    rentLamports,
    totalFeeLamports,
    transactionCount,
    open,
    writes,
    finish,
    cancel,
  };
}

/** Compare a freshly fetched, authenticated account to this plan before retrying a missing write. */
export function nextProofUploadStep(
  plan: TemporaryProofPlan,
  account: { address: Address; programAddress: Address; data: ReadonlyUint8Array },
  slot: bigint,
): ProofWrite | TemporaryStep {
  if (!isU64(slot) || slot < plan.minContextSlot || slot >= plan.expiresAtSlot) throw new ProofError("CONTEXT_MISMATCH", "Unexpected or expired proof buffer");
  return matchUploadCursor(plan, account);
}

/** Check the cursor for readback and cleanup. Only nextProofUploadStep authorizes a live upload. */
export function matchUploadCursor(
  plan: TemporaryProofPlan,
  account: { address: Address; programAddress: Address; data: ReadonlyUint8Array },
): ProofWrite | TemporaryStep {
  const { data } = account;
  function mismatch(): never {
    throw new ProofError("CONTEXT_MISMATCH", "Unexpected or expired proof buffer");
  }
  if (account.address !== plan.buffer || account.programAddress !== plan.programAddress || data.length !== PROOF_BUFFER_SPACE) mismatch();
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (
    !bytesEqual(data.subarray(0, 8), sha256(utf8.encode("account:ProofBuffer")).subarray(0, 8)) ||
    !bytesEqual(data.subarray(8, 40), keys.encode(plan.authority)) ||
    !bytesEqual(data.subarray(40, 72), keys.encode(plan.funder)) ||
    !bytesEqual(data.subarray(72, 104), plan.binding) ||
    !bytesEqual(data.subarray(104, 136), plan.digest) ||
    view.getBigUint64(136, true) !== plan.nonce ||
    view.getBigUint64(144, true) !== plan.expiresAtSlot ||
    view.getUint32(152, true) !== plan.proofBytes
  )
    mismatch();
  const uploaded = view.getUint32(156, true);
  if (uploaded > plan.proofBytes) mismatch();
  for (const write of plan.writes) {
    if (uploaded === write.offset) return write;
    const end = write.offset + write.length;
    const chunk = write.request.instructions[0].data!.subarray(16);
    if (uploaded < end || !bytesEqual(chunk, data.subarray(160 + write.offset, 160 + end))) mismatch();
  }
  return plan.finish;
}
