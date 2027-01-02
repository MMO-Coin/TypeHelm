import { sha256 } from "@noble/hashes/sha2.js";
import {
  AccountRole,
  bytesEqual,
  getAddressEncoder,
  getBase58Encoder,
  getProgramDerivedAddress,
  getTransactionEncoder,
  isAddress,
  isBlockhash,
  isSignature,
  isSignerRole,
  isWritableRole,
  type Address,
  type GetBlockApi,
  type Instruction,
  type ReadonlyUint8Array,
  type Rpc,
  type Signature,
} from "@solana/kit";
import { TransactionCompatibilityError } from "../transactions/errors.js";
import { readTransaction, type HistoricalTransaction, type TransactionReadRpc } from "../transactions/read.js";
import { proofAccounts, proofInstructions } from "./claims.js";
import { resolveProofContext } from "./context.js";
import { decodeCompleteProof, isHash } from "./encoding.js";
import type { ProofArchive } from "./history.js";
import { checkMetadataLength, F1_LIMITS } from "./limits.js";
import { isU64 } from "./metadata.js";
import { le64, proofBinding } from "./temporary.js";
import type { CompleteProof, MetadataProfile } from "./types.js";

/** Pin these independently of the archive. Commitment is the upload digest
 * or the incremental session hash, not a transaction signature. */
export interface SessionAnchor {
  readonly expectedGenesisHash: string;
  readonly programAddress: Address;
  readonly route: "temporary" | "incremental";
  readonly profile: MetadataProfile;
  readonly authority: Address;
  readonly funder: Address;
  readonly session: Address;
  readonly nonce: bigint;
  readonly commitment: ReadonlyUint8Array;
}

export interface SessionPosition {
  readonly signature: Signature;
  readonly slot: bigint;
  readonly blockHash: string;
  readonly transactionIndex: number;
  readonly instructionIndex: number;
}

/** Structural input to @typehelm/history verifyHistoricalRecord. The host
 * supplies its own pinned policy and evidence, never imported verdicts. */
export interface SessionHistoryRecord {
  readonly schemaVersion: 1;
  readonly identity: {
    readonly identityVersion: 1;
    readonly genesisHash: string;
    readonly programId: string;
    readonly blockHash: string;
    readonly slot: bigint;
    readonly transactionIndex: number;
    readonly instructionPath: readonly number[];
    readonly transactionId: { readonly transactionVersion: 0 | 1; readonly scheme: "ed25519"; readonly bytes: Uint8Array };
  };
  readonly transactionBytes: Uint8Array;
}

export interface SessionHistoryOptions {
  /** Authenticated instruction-time snapshots, as in the P1 reader. */
  readonly archives?: readonly ProofArchive[];
  readonly abortSignal?: AbortSignal;
  readonly verifyRecord?: (record: SessionHistoryRecord) => Promise<{
    readonly structure: string;
    readonly identity: string;
    readonly signature: string;
    readonly inclusion: string;
    readonly execution: string;
    readonly sourceAgreement: string;
    readonly dependency: string;
    readonly policy: {
      readonly scope: {
        readonly genesisHash: string;
        readonly programId: string;
        readonly commitment: string;
        readonly startSlot: bigint;
        readonly endSlotExclusive: bigint;
      };
    };
  }>;
}

export type SessionHistoryRpc = TransactionReadRpc & Partial<Rpc<GetBlockApi>>;
export type SessionHistoryResult =
  | { readonly status: "unresolved" | "disputed" | "invalid"; readonly reason: string }
  | { readonly status: "decoded"; readonly complete: CompleteProof }
  | {
      readonly status: "verified";
      readonly complete: CompleteProof;
      readonly anchor: SessionAnchor;
      readonly positions: readonly SessionPosition[];
      readonly expiresAtSlot: bigint;
    };

const text = new TextEncoder();
const tags = [
  "open_proof",
  "write_proof",
  "finish_proof",
  "begin_verification",
  "write_verification_metadata",
  "advance_verification",
  "finish_verification",
] as const;
const instructions = tags.map((name) => ({ name, tag: sha256(text.encode("global:" + name)).subarray(0, 8) }));
const end = sha256(text.encode("proof-end-v1"));
const system = "11111111111111111111111111111111";
const maxUpload = 104 + F1_LIMITS.maxMetadataBytes + 32 * F1_LIMITS.maxDepth;

class Finding extends Error {
  constructor(
    readonly status: "unresolved" | "invalid" | "disputed",
    reason: string,
  ) {
    super(reason);
  }
}
function invalid(reason: string): never {
  throw new Finding("invalid", reason);
}
function missing(reason: string): never {
  throw new Finding("unresolved", reason);
}
function dispute(reason: string): never {
  throw new Finding("disputed", reason);
}
function index(n: number) {
  return Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff;
}
function order(positions: readonly SessionPosition[]) {
  const seen = new Set<Signature>();
  let prior: SessionPosition | undefined;
  for (const p of positions) {
    if (
      !isU64(p.slot) ||
      typeof p.blockHash !== "string" ||
      !isBlockhash(p.blockHash) ||
      typeof p.signature !== "string" ||
      !isSignature(p.signature) ||
      !index(p.transactionIndex) ||
      !index(p.instructionIndex)
    )
      invalid("Malformed transaction position");
    if (prior) {
      if (p.slot < prior.slot || (p.slot === prior.slot && p.transactionIndex < prior.transactionIndex)) invalid("Reversed transaction order");
      if (p.slot === prior.slot && p.blockHash !== prior.blockHash) dispute("Conflicting finalized block hashes");
      if (p.slot === prior.slot && p.transactionIndex === prior.transactionIndex) {
        if (p.signature !== prior.signature || p.instructionIndex <= prior.instructionIndex) invalid("Ambiguous instruction order");
      } else if (seen.has(p.signature)) invalid("Repeated transaction");
    }
    prior = p;
    seen.add(p.signature);
  }
}

async function verifyAdapter(verify: NonNullable<SessionHistoryOptions["verifyRecord"]>, anchor: SessionAnchor, p: SessionPosition, tx: HistoricalTransaction) {
  if (tx.version === "legacy") invalid("Unsupported session version");
  const { expectedGenesisHash: genesisHash, programAddress: programId } = anchor;
  const { blockHash, slot, transactionIndex, instructionIndex } = p;
  const result = await verify({
    schemaVersion: 1,
    identity: {
      identityVersion: 1,
      genesisHash,
      programId,
      blockHash,
      slot,
      transactionIndex,
      instructionPath: [instructionIndex],
      transactionId: { transactionVersion: tx.version, scheme: "ed25519", bytes: Uint8Array.from(getBase58Encoder().encode(p.signature)) },
    },
    transactionBytes: Uint8Array.from(getTransactionEncoder().encode(tx)),
  });
  if (result.sourceAgreement === "disputed" || result.inclusion === "disputed" || result.execution === "failed") dispute("History sources disagree");
  const scope = result.policy.scope;
  if (
    scope.genesisHash !== genesisHash ||
    scope.programId !== programId ||
    scope.commitment !== "finalized" ||
    !isU64(scope.startSlot) ||
    typeof scope.endSlotExclusive !== "bigint" ||
    slot < scope.startSlot ||
    slot >= scope.endSlotExclusive ||
    result.structure === "invalid" ||
    result.identity === "mismatched" ||
    result.signature === "invalid"
  )
    invalid("Historical verification rejected this record");
  if (
    result.dependency !== "ready" ||
    result.structure !== "valid" ||
    result.identity !== "matched" ||
    result.signature !== "valid" ||
    result.inclusion !== "verified" ||
    result.execution !== "successful" ||
    result.sourceAgreement !== "agreed"
  )
    missing("Insufficient independent history");
}

async function fetchSteps(rpc: SessionHistoryRpc, anchor: SessionAnchor, positions: readonly SessionPosition[], options: SessionHistoryOptions) {
  const { abortSignal, verifyRecord } = options;
  const steps = [];
  const referenced = new Map<Signature, Set<number>>();
  for (const { signature, instructionIndex } of positions) {
    if (!referenced.has(signature)) referenced.set(signature, new Set());
    referenced.get(signature)!.add(instructionIndex);
  }
  let block: { slot: bigint; hash: string; signatures: readonly string[] } | undefined;
  let tx: HistoricalTransaction | null = null;
  for (const p of positions) {
    abortSignal?.throwIfAborted();
    if (tx?.signature !== p.signature) {
      tx = await readTransaction(rpc, p.signature, {
        expectedGenesisHash: anchor.expectedGenesisHash,
        commitment: "finalized",
        maxSupportedTransactionVersion: 1,
        abortSignal,
      });
      if (!tx || !tx.meta) missing("Finalized transaction or outcome unavailable");
      if (tx.version === "legacy" || tx.err !== null) invalid("Only successful v0 or v1 transactions can advance a session");
      if (tx.slot !== p.slot) dispute("Transaction slot disagrees with archive");
      const indexes = referenced.get(p.signature)!;
      if (
        tx.instructions.some(
          (ix, i) => !indexes.has(i) && ix.programAddress === anchor.programAddress && ix.accounts?.some((a) => a.address === anchor.session),
        )
      )
        missing("Unreferenced session instruction");
      if (rpc.getBlock) {
        if (block?.slot !== p.slot) {
          const value = await rpc
            .getBlock(p.slot, { commitment: "finalized", transactionDetails: "signatures", rewards: false, maxSupportedTransactionVersion: 1 })
            .send({ abortSignal });
          if (!value || !Array.isArray(value.signatures)) missing("Finalized transaction order unavailable");
          block = { slot: p.slot, hash: value.blockhash, signatures: value.signatures.slice() };
        }
        if (block.hash !== p.blockHash || block.signatures[p.transactionIndex] !== p.signature) dispute("Finalized block position disagrees with archive");
      } else if (!verifyRecord) missing("No trusted order evidence");
    }
    const ix = tx.instructions[p.instructionIndex];
    if (!ix || ix.programAddress !== anchor.programAddress || !ix.data) invalid("Wrong session instruction");
    const name = instructions.find((t) => bytesEqual(t.tag, ix.data!.subarray(0, 8)))?.name;
    if (!name) invalid("Unexpected session operation");
    if (verifyRecord) await verifyAdapter(verifyRecord, anchor, p, tx);
    steps.push({ p, ix, name, data: Uint8Array.from(ix.data.subarray(8)) });
  }
  return steps;
}

type Step = Awaited<ReturnType<typeof fetchSteps>>[number];
function participants(ix: Instruction, expected: readonly string[], finish: boolean) {
  const accounts = ix.accounts ?? [];
  if (accounts.length < expected.length || (!finish && accounts.length !== expected.length)) invalid("Invalid account count");
  for (const [i, address] of expected.entries()) {
    const meta = accounts[i];
    if (meta.address !== address) invalid("Account substitution");
    if (i === 0 && !isSignerRole(meta.role)) invalid("Missing authority");
    if (i === 1 && expected.length > 2 && (isSignerRole(meta.role) || (finish && !isWritableRole(meta.role)))) invalid("Invalid record");
    if (i === 2 && meta.role !== AccountRole.READONLY) invalid("Invalid evidence privileges");
    if ((expected.length === 2 && i === 1) || (expected.length === 6 && i === 4) || (expected.length === 4 && i === 3) || (finish && i === 3)) {
      if (meta.role !== AccountRole.WRITABLE) invalid("Invalid session privileges");
    }
    if (expected.length === 6 && i === 3 && meta.role !== AccountRole.WRITABLE_SIGNER) invalid("Missing funding signer");
    if (finish && i === 4 && !isWritableRole(meta.role)) invalid("Invalid refund account");
    if (i === 5 && meta.role !== AccountRole.READONLY) invalid("Invalid system account");
  }
}

function opening(step: Step, anchor: SessionAnchor) {
  const incremental = anchor.route === "incremental";
  if (step.name !== (incremental ? "begin_verification" : "open_proof")) {
    if (step.name === "begin_verification" || step.name === "open_proof") invalid("Wrong session route");
    missing("Missing opening transaction");
  }
  const bytes = step.data;
  if (bytes.length !== (incremental ? 124 : 92)) invalid("Invalid opening layout");
  const view = new DataView(bytes.buffer);
  const nonce = view.getBigUint64(incremental ? 96 : 32, true);
  const expiresAtSlot = view.getBigUint64(incremental ? 104 : 44, true);
  const length = view.getUint32(incremental ? 120 : 40, true);
  if (nonce !== anchor.nonce || expiresAtSlot <= step.p.slot) invalid("Invalid session nonce or expiry");
  if (incremental) checkMetadataLength(length);
  else if (length < 168 || length > maxUpload) invalid("Invalid upload size");
  const binding = incremental ? bytes.slice(0, 32) : bytes.slice(60);
  const digest = incremental ? bytes.slice(32, 64) : bytes.slice(0, 32);
  const remaining = incremental ? bytes.slice(64, 96) : end;
  const commitment = incremental ? sha256(Uint8Array.from([...text.encode("proof-session-v1"), ...binding, ...digest, ...remaining])) : digest;
  if (!bytesEqual(commitment, anchor.commitment)) invalid("Wrong proof commitment");
  return { binding, digest, remaining, length, expiresAtSlot };
}

async function reconstruct(anchor: SessionAnchor, steps: Step[], archives: readonly ProofArchive[]): Promise<SessionHistoryResult> {
  const { programAddress, session, authority, funder, route, profile } = anchor;
  const incremental = route === "incremental";
  const first = steps[0],
    last = steps[steps.length - 1];
  const open = opening(first, anchor);
  const [expected] = await getProgramDerivedAddress({
    programAddress,
    seeds: [text.encode(incremental ? "verify" : "proof"), getAddressEncoder().encode(authority), anchor.commitment, le64(anchor.nonce)],
  });
  if (expected !== session) invalid("Wrong session PDA");
  const evidence = first.ix.accounts?.[2]?.address;
  if (!evidence) invalid("Missing evidence account");
  const { record } = await proofAccounts(programAddress, authority, { owner: programAddress, address: evidence });
  const prefix = [authority, record, evidence];
  participants(first.ix, [...prefix, funder, session, system], false);
  if (last.name !== (incremental ? "finish_verification" : "finish_proof")) {
    if (steps.some((s) => s.name.startsWith("finish_"))) invalid("Unexpected finish position");
    missing("Missing finish");
  }
  if (last.data.length || last.p.slot >= open.expiresAtSlot) invalid("Expired or malformed finish");
  participants(last.ix, [...prefix, session, funder], true);
  const bytes = new Uint8Array(open.length);
  // A forward gap can also be a reversed pair. Check later offsets before
  // classifying incomplete evidence as recoverable.
  const middle = steps.slice(1, -1);
  let priorWrite = -1,
    priorAdvance = -1;
  for (const { name, data } of middle) {
    if (data.length < 4) invalid("Missing step cursor");
    const cursor = new DataView(data.buffer).getUint32(0, true);
    if (incremental && name === "advance_verification") {
      if (cursor <= priorAdvance) invalid("Reversed or duplicate advance");
      priorAdvance = cursor;
    } else {
      if (name !== (incremental ? "write_verification_metadata" : "write_proof") || priorAdvance >= 0 || cursor <= priorWrite)
        invalid("Unexpected or out-of-order write");
      priorWrite = cursor;
    }
  }
  let offset = 0,
    remaining = open.remaining;
  const siblings: Uint8Array[] = [];
  for (const { name, data, ix } of middle) {
    const view = new DataView(data.buffer);
    if (name === (incremental ? "write_verification_metadata" : "write_proof")) {
      participants(ix, incremental ? [...prefix, session] : [authority, session], false);
      if (siblings.length || data.length <= 8 || view.getUint32(4, true) !== data.length - 8 || (incremental && data.length > 520))
        invalid("Invalid write framing");
      const start = view.getUint32(0, true);
      if (start < offset || start + data.length - 8 > bytes.length) invalid("Overlapping or out-of-bounds upload");
      if (start > offset) missing("Missing upload segment");
      bytes.set(data.subarray(8), offset);
      offset += data.length - 8;
    } else if (incremental && name === "advance_verification") {
      participants(ix, [...prefix, session], false);
      if (data.length < 40) invalid("Invalid advance header");
      const cursor = view.getUint32(0, true),
        count = view.getUint32(36, true);
      if (!count || count > 16 || cursor + count > F1_LIMITS.maxDepth || data.length !== 40 + count * 32 || cursor < siblings.length)
        invalid("Invalid advance cursor");
      if (cursor > siblings.length || offset < bytes.length) missing("Missing metadata or path segment");
      const chunk = sha256(Uint8Array.from([...text.encode("proof-chunk-v1"), ...data.subarray(0, 36), ...data.subarray(40)]));
      if (!bytesEqual(chunk, remaining)) invalid("Wrong path commitment");
      remaining = data.slice(4, 36);
      for (let i = 0; i < count; i++) siblings.push(data.slice(40 + i * 32, 72 + i * 32));
    } else invalid("Unexpected session operation");
  }
  if (offset !== bytes.length || !bytesEqual(remaining, end)) missing("Incomplete upload or verification path");
  if (!bytesEqual(sha256(bytes), open.digest)) invalid("Wrong payload digest");

  const payload = incremental ? undefined : decodeCompleteProof(bytes, profile);
  if (!archives.length && payload) return { status: "decoded", complete: payload };
  const snapshots = new Map<string, ProofArchive>();
  for (const archive of archives) {
    const key = archive.signature + ":" + archive.instructionIndex;
    if (archive.genesisHash !== anchor.expectedGenesisHash || archive.profile !== profile || archive.checkpoint || snapshots.has(key))
      invalid("Ambiguous or foreign snapshot");
    snapshots.set(key, archive);
  }
  // Temporary writes only touch the buffer. Every other step reads market evidence.
  for (const { name, p } of steps) {
    const key = p.signature + ":" + p.instructionIndex;
    const archive = snapshots.get(key);
    if (!archive) {
      if (name === "write_proof") continue;
      missing("Missing instruction-time market evidence");
    }
    snapshots.delete(key);
    const { context } = archive;
    if (context.slot !== p.slot || context.expected.programAddress !== programAddress || context.expected.recordAddress !== evidence)
      invalid("Snapshot belongs to a different instruction or slot");
    if (context.records?.length === 0) missing("Missing authenticated market snapshot");
    const snapshot = resolveProofContext(context, payload?.siblings.length ?? siblings.length);
    if (open.expiresAtSlot > snapshot.validUntilSlot || !bytesEqual(proofBinding(record, snapshot, profile), open.binding))
      invalid("Historical market binding changed");
  }
  if (snapshots.size) invalid("Unmatched historical snapshot");
  const context = archives.find((a) => a.signature === last.p.signature && a.instructionIndex === last.p.instructionIndex)!.context;
  const { network, market, checkpoint } = context.records[0];
  const complete = payload ?? { network, market, checkpoint, metadata: bytes, siblings };
  await proofInstructions({ programAddress, authority, claimed: false, verifier: "evidence", profile, context, proof: complete });
  return { status: "verified", anchor, positions: steps.map((s) => s.p), complete, expiresAtSlot: open.expiresAtSlot };
}

/** Read-only replay. Coordinates are hints until independently matched against
 * finalized history. Neither the journal nor current account state can fill gaps. */
export async function reconstructProofSession(
  rpc: SessionHistoryRpc,
  expected: SessionAnchor,
  positions: readonly SessionPosition[],
  options: SessionHistoryOptions = {},
): Promise<SessionHistoryResult> {
  const { abortSignal, verifyRecord } = options;
  abortSignal?.throwIfAborted();
  try {
    if (!Array.isArray(positions) || positions.length > maxUpload + 2 || (options.archives?.length ?? 0) > maxUpload + 2)
      invalid("Invalid session evidence size");
    if (!positions.length) missing("Empty session history");
    const { expectedGenesisHash, programAddress, authority, funder, session, nonce, commitment, route, profile } = expected;
    const anchor = { expectedGenesisHash, programAddress, authority, funder, session, nonce, commitment: structuredClone(commitment), route, profile };
    if (
      typeof anchor.expectedGenesisHash !== "string" ||
      !isBlockhash(anchor.expectedGenesisHash) ||
      ![anchor.programAddress, anchor.authority, anchor.funder, anchor.session].every((a) => typeof a === "string" && isAddress(a)) ||
      !isU64(anchor.nonce) ||
      !isHash(anchor.commitment) ||
      !["temporary", "incremental"].includes(anchor.route) ||
      !["utf8", "binary-v1"].includes(anchor.profile)
    )
      invalid("Invalid session scope");
    const refs = positions.map(({ signature, slot, transactionIndex, instructionIndex, blockHash }) => ({
      signature,
      slot,
      transactionIndex,
      instructionIndex,
      blockHash,
    }));
    order(refs);
    const archives = structuredClone(options.archives ?? []);
    let steps: Step[];
    try {
      steps = await fetchSteps(rpc, anchor, refs, { verifyRecord, abortSignal });
    } catch (error) {
      if (error instanceof Finding || error instanceof TransactionCompatibilityError) throw error;
      if (error && typeof error === "object" && "code" in error && error.code === "CONFLICTING_EVIDENCE") dispute("History sources disagree");
      missing("Historical provider unavailable");
    }
    const result = await reconstruct(anchor, steps, archives);
    abortSignal?.throwIfAborted();
    return result;
  } catch (error) {
    abortSignal?.throwIfAborted();
    if (error instanceof Finding) return { status: error.status, reason: error.message };
    if (error instanceof TransactionCompatibilityError && error.code === "RPC_VERSION_UNSUPPORTED")
      return { status: "unresolved", reason: "Unsupported history endpoint" };
    return { status: "invalid", reason: "Malformed or unauthenticated session evidence" };
  }
}
