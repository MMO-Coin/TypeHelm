import { mismatch, pin } from "./archive.js";
import { byteView } from "./canonical.js";
import { hashFields } from "./digest.js";
import { HistoryError } from "./errors.js";
import { capacity, checkTreeId, isDigest, treeContext, type MerkleRoot } from "./frontier.js";
import { checkBytes, encodeObject, parseCanonicalMetadata } from "./pageDirectory.js";
import { validateVerificationPolicy } from "./policy.js";
import { resolveReconstructionLimits } from "./reconstructionLimits.js";
import {
  invalidReconstruction as invalid,
  reconstructionFields as fields,
  type ReconstructionOptions,
  type ReconstructionCheckpoint,
  type ReconstructionReceipt,
  type ReconstructionSummary,
} from "./reconstructionTypes.js";
import { sameBytes } from "./signatures.js";

export type ReceiptLimits = Pick<ReconstructionOptions, "limits" | "verificationLimits">;
export type ReconstructionClaim = Omit<ReconstructionReceipt, "schemaVersion" | "digest"> & {
  readonly manifestRef: string | null;
};

export interface PortableReconstructionReceipt extends ReconstructionReceipt {
  readonly manifestRef: string | null;
  /** Historical result, independent of transport and observer-local metadata. */
  readonly commitmentDigest: string;
  readonly summary: ReconstructionSummary & {
    readonly status: "verified" | "reconstructed" | "incomplete" | "disputed";
    readonly root: MerkleRoot;
    readonly checkpoint: ReconstructionCheckpoint;
  };
}

const references = ["observerRef", "evidenceRef", "manifestRef", "manifestDigest", "catalogDigest", "policy", "summary"];
const envelope = ["schemaVersion", ...references, "commitmentDigest", "digest"];
const progress = [
  "schemaVersion",
  "status",
  "root",
  "expectedRecords",
  "retrievedRecords",
  "readyRecords",
  "missingRecords",
  "remainingRecords",
  "disputedRecords",
  "checkpoint",
];
const head = ["schemaVersion", "generation", "previousDigest", "digest", "operationId", "contextHash", "manifestDigest", "catalogDigest"];

function version(value: unknown) {
  if (value !== 1) throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported reconstruction receipt version");
}
function reference(value: unknown, field: string) {
  if (typeof value !== "string" || !/^[!-~]{1,256}$/.test(value)) invalid(field);
  return value;
}
function digest(value: unknown, field: string) {
  if (!isDigest(value)) invalid(field);
  return value;
}
function uint(value: unknown, wire: boolean) {
  if (wire) {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value)) invalid("counter");
    return BigInt(value) < capacity ? BigInt(value) : invalid("counter");
  }
  if (typeof value !== "bigint" || value < 0n || value >= capacity) invalid("counter");
  return value;
}

function checkpoint(input: unknown, root: MerkleRoot, manifestDigest: string | null, catalogDigest: string | null, wire: boolean) {
  const row = fields(input, wire ? head : [...head, "snapshot", "nextLeafIndex", "lastIdentity", "lastPosition", "replayDigest"], "checkpoint");
  version(row.schemaVersion);
  const generation = uint(row.generation, wire);
  const previousDigest = row.previousDigest === null ? null : digest(row.previousDigest, "previousDigest");
  if (!generation || generation > (root.leafCount || 1n) || (generation === 1n) !== (previousDigest === null)) invalid("generation");
  if (row.contextHash !== root.contextHash || row.manifestDigest !== manifestDigest || row.catalogDigest !== catalogDigest) invalid("checkpoint.context");
  if ("nextLeafIndex" in row && row.nextLeafIndex !== root.leafCount) invalid("checkpoint.nextLeafIndex");
  if ("snapshot" in row) {
    const snapshot = fields(row.snapshot, ["root", "frontier"], "snapshot");
    const saved = fields(snapshot.root, ["schemaVersion", "algorithm", "treeId", "contextHash", "hash", "leafCount"], "snapshot.root");
    if (saved.hash !== root.hash || saved.contextHash !== root.contextHash || saved.leafCount !== root.leafCount || saved.treeId !== root.treeId)
      invalid("checkpoint.root");
  }
  return Object.freeze({
    schemaVersion: 1 as const,
    generation,
    previousDigest,
    digest: digest(row.digest, "checkpoint.digest"),
    operationId: digest(row.operationId, "operationId"),
    contextHash: root.contextHash,
    manifestDigest,
    catalogDigest,
  });
}

function summary(input: unknown, manifestDigest: string | null, catalogDigest: string | null, wire: boolean): PortableReconstructionReceipt["summary"] {
  const row = fields(input, wire ? progress : [...progress, "archiveIntegrity", "bytes"], "summary");
  version(row.schemaVersion);
  if ("archiveIntegrity" in row && row.archiveIntegrity !== "matched") invalid("archiveIntegrity");
  const { status } = row;
  if (status !== "verified" && status !== "reconstructed" && status !== "disputed" && status !== "incomplete") invalid("status");
  const tree = fields(row.root, ["schemaVersion", "algorithm", "treeId", "contextHash", "hash", "leafCount"], "root");
  version(tree.schemaVersion);
  if (tree.algorithm !== "sha256") throw new HistoryError("UNSUPPORTED_SCHEMA", "Unsupported receipt tree algorithm");
  const root = pin({ ...tree, leafCount: uint(tree.leafCount, wire) } as MerkleRoot);
  checkTreeId(root.treeId);
  const expectedRecords = row.expectedRecords === null ? null : uint(row.expectedRecords, wire);
  const retrievedRecords = uint(row.retrievedRecords, wire),
    readyRecords = uint(row.readyRecords, wire);
  const missingRecords = uint(row.missingRecords, wire),
    disputedRecords = uint(row.disputedRecords, wire);
  const remainingRecords = row.remainingRecords === null ? null : uint(row.remainingRecords, wire);
  if (retrievedRecords !== root.leafCount || readyRecords + disputedRecords > retrievedRecords || retrievedRecords + missingRecords >= capacity)
    invalid("counts");
  if (expectedRecords === null) {
    if (remainingRecords !== null || readyRecords || disputedRecords || status !== "reconstructed") invalid("unknown");
  } else if (!manifestDigest || expectedRecords !== retrievedRecords + missingRecords || remainingRecords !== expectedRecords - readyRecords)
    invalid("coverage");
  if (!manifestDigest && missingRecords) invalid("manifest");
  if (status === "disputed" ? disputedRecords === 0n : disputedRecords !== 0n) invalid("disputedRecords");
  if (status === "verified" && (remainingRecords !== 0n || missingRecords !== 0n || disputedRecords !== 0n)) invalid("completion");
  if (status === "incomplete" && !remainingRecords) invalid("remainingRecords");
  if (status === "reconstructed" && readyRecords && (readyRecords !== retrievedRecords || remainingRecords === 0n)) invalid("readyRecords");
  const saved = checkpoint(row.checkpoint, root, manifestDigest, catalogDigest, wire);
  return Object.freeze({
    schemaVersion: 1,
    status,
    root,
    expectedRecords,
    retrievedRecords,
    readyRecords,
    missingRecords,
    remainingRecords,
    disputedRecords,
    checkpoint: saved,
  }) as PortableReconstructionReceipt["summary"];
}

export function historicalCommitment(
  policy: ReconstructionReceipt["policy"],
  manifestRef: string | null,
  manifestDigest: string | null,
  summary: ReconstructionSummary,
) {
  const { status, root, expectedRecords, retrievedRecords, readyRecords, missingRecords, remainingRecords, disputedRecords } = summary;
  return hashFields([
    "THRR/commitment/1",
    policy,
    manifestRef,
    manifestDigest,
    status,
    root,
    expectedRecords,
    retrievedRecords,
    readyRecords,
    missingRecords,
    remainingRecords,
    disputedRecords,
  ]);
}

async function seal(input: unknown, mode: "create" | "encode" | "decode", maxBytes: number) {
  const row = fields(input, mode === "create" ? references : envelope, "receipt");
  if (mode !== "create") version(row.schemaVersion);
  const observerRef = reference(row.observerRef, "observerRef"),
    evidenceRef = reference(row.evidenceRef, "evidenceRef");
  const manifestRef = row.manifestRef === null ? null : reference(row.manifestRef, "manifestRef");
  const manifestDigest = row.manifestDigest === null ? null : digest(row.manifestDigest, "manifestDigest");
  const catalogDigest = row.catalogDigest === null ? null : digest(row.catalogDigest, "catalogDigest");
  if ((manifestDigest === null) !== (manifestRef === null) || (catalogDigest && !manifestDigest)) invalid("manifest");
  const policy = validateVerificationPolicy(row.policy);
  const result = summary(row.summary, manifestDigest, catalogDigest, mode === "decode");
  const { root } = result;
  if ((await treeContext(root.treeId, policy.scope, manifestDigest)).contextHash !== root.contextHash) mismatch("receipt.contextHash");
  const commitmentDigest = await historicalCommitment(policy, manifestRef, manifestDigest, result);
  const body = { schemaVersion: 1 as const, observerRef, evidenceRef, manifestRef, manifestDigest, catalogDigest, policy, summary: result, commitmentDigest };
  const checksum = await hashFields(["THRR/receipt/1", body]);
  if (mode !== "create" && (row.commitmentDigest !== commitmentDigest || row.digest !== checksum)) mismatch("receipt.digest");
  const receipt = Object.freeze({ ...body, digest: checksum });
  return { receipt, bytes: encodeObject(receipt, maxBytes, "maxReceiptBytes") };
}

function limit(options: ReceiptLimits) {
  return resolveReconstructionLimits(options.limits, options.verificationLimits).maxReceiptBytes;
}

/** Project a final result onto the portable fields. Local frames, replay
 * frontiers, timings and host details never enter the wire representation. */
export async function createReconstructionReceipt(claim: ReconstructionClaim, options: ReceiptLimits = {}): Promise<PortableReconstructionReceipt> {
  return (await seal(claim, "create", limit(options))).receipt;
}

export async function encodeReconstructionReceipt(receipt: PortableReconstructionReceipt, options: ReceiptLimits = {}): Promise<Uint8Array> {
  return (await seal(receipt, "encode", limit(options))).bytes;
}

/** Revalidate even in-memory copies before comparing observer claims. */
export async function checkedReceipt(input: PortableReconstructionReceipt | Uint8Array, options: ReceiptLimits) {
  return input instanceof Uint8Array ? decodeReconstructionReceipt(input, options) : (await seal(input, "encode", limit(options))).receipt;
}

/** Parse only canonical compact JSON. A valid checksum authenticates no observer. */
export async function decodeReconstructionReceipt(input: Uint8Array, options: ReceiptLimits = {}): Promise<PortableReconstructionReceipt> {
  const maxBytes = limit(options);
  const view = byteView(input, "receipt");
  checkBytes(view.length, maxBytes, "maxReceiptBytes");
  const bytes = view.slice();
  const raw = parseCanonicalMetadata(bytes, 0, invalid);
  const sealed = await seal(raw, "decode", maxBytes);
  // Require the v1 field order and decimal representation as well.
  if (!sameBytes(bytes, sealed.bytes)) invalid("encoding");
  return sealed.receipt;
}
