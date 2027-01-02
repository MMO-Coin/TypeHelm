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
import { TransactionCompatibilityError } from "../transactions/errors.js";
import { proofInstruction } from "./claims.js";
import { decodeCompleteProof } from "./encoding.js";
import { ProofError } from "./errors.js";
import { computeProofRoot } from "./hashing.js";
import { checkMetadataLength } from "./limits.js";
import { isU64 } from "./metadata.js";
import {
  requireStepFits,
  largestChunk,
  le64,
  proofBinding,
  sessionFees,
  validateSession,
  type TemporaryProofOptions,
  type ProofSessionPlan,
  type TemporaryStep,
  type ProofWrite,
} from "./temporary.js";
import type { MetadataProfile, ProofContextRecord } from "./types.js";

const text = new TextEncoder();
const keys = getAddressEncoder();
const system = address("11111111111111111111111111111111");
const end = sha256(text.encode("proof-end-v1"));
const headerBytes = 233;
const discriminator = sha256(text.encode("account:ProofProgress")).subarray(0, 8);

export function verificationSpace(metadataBytes: number) {
  checkMetadataLength(metadataBytes);
  return headerBytes + metadataBytes;
}
export interface IncrementalProofOptions extends TemporaryProofOptions {
  /** Upper bound per verification instruction. The planner also enforces the packet ceiling. */
  readonly maxSiblingsPerStep: number;
}
export interface VerificationStep extends TemporaryStep {
  readonly cursor: number;
  readonly count: number;
  /** Expected account fields immediately before this step. */
  readonly remaining: ReadonlyUint8Array;
  readonly node: ReadonlyUint8Array;
}

export interface IncrementalProofPlan extends ProofSessionPlan {
  readonly progress: Address;
  readonly session: ReadonlyUint8Array;
  readonly metadata: ReadonlyUint8Array;
  readonly metadataDigest: ReadonlyUint8Array;
  readonly depth: number;
  readonly root: ReadonlyUint8Array;
  readonly space: number;
  readonly advances: readonly VerificationStep[];
}

function le32(n: number) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}
function concat(...parts: ReadonlyUint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let offset = 0;
  for (const b of parts) {
    out.set(b, offset);
    offset += b.length;
  }
  return out;
}

export function cancelVerificationInstruction(plan: { programAddress: Address; progress: Address; funder: Address }, caller: Address): Instruction {
  return proofInstruction(
    plan.programAddress,
    [
      { address: caller, role: AccountRole.READONLY_SIGNER },
      { address: plan.progress, role: AccountRole.WRITABLE },
      { address: plan.funder, role: AccountRole.WRITABLE },
    ],
    "cancel_verification",
    new Uint8Array(),
  );
}

export async function buildIncrementalProof(
  options: IncrementalProofOptions,
  full: Instruction,
  leaf: Uint8Array,
  funder: Address,
  slot: bigint,
  snapshot: ProofContextRecord,
  profile: MetadataProfile,
  quote: (ix: Instruction, finish: boolean) => TemporaryStep,
): Promise<IncrementalProofPlan | "TRANSACTION_COUNT_EXCEEDED"> {
  validateSession(options, full, slot, snapshot);
  const { programAddress, nonce, expiresAtSlot, maxRentLamports, maxSiblingsPerStep } = options;
  if (!Number.isInteger(maxSiblingsPerStep) || maxSiblingsPerStep < 1 || maxSiblingsPerStep > 16)
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIMIT", "Expected 1 to 16 siblings per verification step");
  const [signer, record, evidence, ...extra] = full.accounts!;
  const authority = signer.address;
  const { metadata, siblings } = decodeCompleteProof(full.data!.subarray(8), profile);
  const depth = siblings.length;
  const binding = proofBinding(record.address, snapshot, profile);
  const metadataDigest = sha256(Uint8Array.from(metadata));
  const readonlyRecord = { ...record, role: AccountRole.READONLY };
  const derive = async (session: Uint8Array) =>
    (await getProgramDerivedAddress({ programAddress, seeds: [text.encode("verify"), keys.encode(authority), session, le64(nonce)] }))[0];
  const build = (name: string, progress: Address, data: Uint8Array) =>
    quote(proofInstruction(programAddress, [signer, readonlyRecord, evidence, { address: progress, role: AccountRole.WRITABLE }], name, data), false);
  // The chunk boundaries determine the PDA. Check the actual address at each width,
  // including its lookup-table placement, before committing to a partition.
  async function partition(width: number) {
    const chunks = [];
    let tail: Uint8Array = end;
    for (let i = Math.floor((depth - 1) / width) * width; i >= 0; i -= width) {
      const group = siblings.slice(i, i + width);
      const path = concat(...group);
      const data = concat(le32(i), tail, le32(group.length), path);
      tail = sha256(concat(text.encode("proof-chunk-v1"), le32(i), tail, path));
      chunks.push({ cursor: i, group, data, remaining: tail });
    }
    const session = sha256(concat(text.encode("proof-session-v1"), binding, metadataDigest, tail));
    const progress = await derive(session);
    return { progress, session, tail, chunks: chunks.reverse() };
  }
  let width = Math.min(maxSiblingsPerStep, depth);
  let chosen = await partition(width);
  while (!build("advance_verification", chosen.progress, chosen.chunks[0].data).size.fits) {
    if (--width === 0) throw new TransactionCompatibilityError("TRANSACTION_TOO_LARGE", "No room for a single sibling");
    chosen = await partition(width);
  }
  const { progress, session, tail, chunks } = chosen;
  if (funder === progress || extra.some((m) => m.address === progress))
    throw new ProofError("CONTEXT_MISMATCH", "Verification PDA conflicts with claim accounts");
  const writable = { address: progress, role: AccountRole.WRITABLE };
  const open = quote(
    proofInstruction(
      programAddress,
      [signer, readonlyRecord, evidence, { address: funder, role: AccountRole.WRITABLE_SIGNER }, writable, { address: system, role: AccountRole.READONLY }],
      "begin_verification",
      concat(binding, metadataDigest, tail, le64(nonce), le64(expiresAtSlot), le64(maxRentLamports), le32(metadata.length)),
    ),
    false,
  );
  const finish = quote(
    proofInstruction(
      programAddress,
      [signer, record, evidence, writable, { address: funder, role: AccountRole.WRITABLE }, ...extra],
      "finish_verification",
      new Uint8Array(),
    ),
    true,
  );
  const cancel = quote(cancelVerificationInstruction({ programAddress, progress, funder }, authority), false);
  requireStepFits(open);
  requireStepFits(finish);
  requireStepFits(cancel);
  const writeSize = largestChunk(Math.min(512, metadata.length), (n) => build("write_verification_metadata", progress, new Uint8Array(8 + n)).size.fits);
  const transactionCount = 2 + Math.ceil(metadata.length / writeSize) + chunks.length;
  if (transactionCount > options.maxTransactions) return "TRANSACTION_COUNT_EXCEEDED";
  const writes: ProofWrite[] = [];
  for (let offset = 0; offset < metadata.length; offset += writeSize) {
    const part = metadata.subarray(offset, offset + writeSize);
    const step = build("write_verification_metadata", progress, concat(le32(offset), le32(part.length), part));
    requireStepFits(step);
    writes.push({ ...step, offset, length: part.length });
  }
  const advances: VerificationStep[] = [];
  let node: Uint8Array = leaf;
  for (const { cursor, group, data, remaining } of chunks) {
    const step = build("advance_verification", progress, data);
    requireStepFits(step);
    advances.push({ ...step, cursor, count: group.length, node, remaining });
    node = computeProofRoot(node, group);
  }
  if (!bytesEqual(node, snapshot.root)) throw new ProofError("CONTEXT_MISMATCH", "Verification steps do not lead to the expected root");
  const totalFeeLamports = sessionFees([open, ...writes, ...advances, finish], options.maxTotalFeeLamports);
  return {
    version: open.size.version,
    programAddress,
    authority,
    funder,
    progress,
    binding,
    session,
    nonce,
    expiresAtSlot,
    minContextSlot: slot,
    metadata,
    metadataDigest,
    depth,
    root: node,
    space: verificationSpace(metadata.length),
    rentLamports: options.rentLamports,
    transactionCount,
    totalFeeLamports,
    open,
    writes,
    advances,
    finish,
    cancel,
  };
}

/** Match a confirmed program-owned checkpoint to a step of the original plan. */
export function nextVerificationStep(
  plan: IncrementalProofPlan,
  account: { address: Address; programAddress: Address; data: ReadonlyUint8Array },
  slot: bigint,
  lastConfirmedSlot: bigint = plan.minContextSlot,
): TemporaryStep {
  if (!isU64(slot) || !isU64(lastConfirmedSlot) || slot < lastConfirmedSlot || slot < plan.minContextSlot || slot >= plan.expiresAtSlot)
    throw new ProofError("CONTEXT_MISMATCH", "Unexpected, stale or expired verification state");
  const step = matchVerificationCursor(plan, account);
  if (!step.preparation || slot === plan.minContextSlot) return step;
  return { ...step, preparation: { ...step.preparation, minContextSlot: slot } };
}

/** Validate the cursor even when the only remaining action is cleanup. */
export function matchVerificationCursor(
  plan: IncrementalProofPlan,
  account: { address: Address; programAddress: Address; data: ReadonlyUint8Array },
): TemporaryStep {
  const { data } = account;
  function mismatch(): never {
    throw new ProofError("CONTEXT_MISMATCH", "Unexpected, stale or expired verification state");
  }
  if (account.address !== plan.progress || account.programAddress !== plan.programAddress || data.length !== plan.space) mismatch();
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const cursor = view.getUint32(216, true);
  const received = view.getUint32(229, true);
  const check = (offset: number, bytes: ReadonlyUint8Array) => bytesEqual(data.subarray(offset, offset + bytes.length), bytes);
  if (
    !check(0, discriminator) ||
    !check(8, keys.encode(plan.authority)) ||
    !check(40, keys.encode(plan.funder)) ||
    !check(72, plan.binding) ||
    !check(104, plan.session) ||
    view.getBigUint64(200, true) !== plan.nonce ||
    view.getBigUint64(208, true) !== plan.expiresAtSlot ||
    view.getUint32(220, true) !== plan.depth ||
    view.getUint32(224, true) !== plan.metadata.length
  )
    mismatch();
  if (data[228] === 0) {
    const write = plan.writes.find((w) => w.offset === received);
    if (
      !write ||
      cursor !== 0 ||
      !check(136, plan.advances[0].remaining) ||
      !check(168, plan.metadataDigest) ||
      !check(headerBytes, plan.metadata.subarray(0, received))
    )
      return mismatch();
    return write;
  }
  if (data[228] !== 1 || received !== 0) mismatch();
  if (cursor === plan.depth) {
    if (!check(136, end) || !check(168, plan.root)) mismatch();
    return plan.finish;
  }
  const step = plan.advances.find((s) => s.cursor === cursor);
  if (!step || !check(136, step.remaining) || !check(168, step.node)) return mismatch();
  return step;
}
