import { mismatch } from "./archive.js";
import { fieldBytes } from "./digest.js";
import { HistoryError } from "./errors.js";
import { acceptedManifest } from "./manifest.js";
import { frameSource, type GlobalMerkleSource, type OrderedSource } from "./orderedFrames.js";
import { checkRead } from "./partitionHeads.js";
import { replayReceiptEvidence } from "./reconstruction.js";
import { validateReconstructionOptions } from "./reconstructionOptions.js";
import { createReconstructionReceipt, decodeReconstructionReceipt, historicalCommitment, type PortableReconstructionReceipt } from "./reconstructionReceipt.js";
import type { ReconstructionOptions, ReconstructionSummary } from "./reconstructionTypes.js";
import type { HistoricalReadOptions } from "./rpc.js";
import { sameBytes } from "./signatures.js";

export interface ReceiptVerification {
  readonly status: "matched";
  readonly receipt: PortableReconstructionReceipt;
  /** Computed from the verifier's own frames and authenticated findings. */
  readonly localSummary: ReconstructionSummary;
}

function manifestReference(source: OrderedSource) {
  return source.coverage ? acceptedManifest(source.coverage).manifestRef : null;
}

/** Rebuild before export, including incomplete or disputed findings. */
export async function exportReconstructionReceipt(
  source: GlobalMerkleSource,
  options: ReconstructionOptions,
  metadata: { readonly observerRef: string; readonly evidenceRef: string } & HistoricalReadOptions,
): Promise<PortableReconstructionReceipt> {
  const { observerRef, evidenceRef, abortSignal } = metadata;
  const read = Object.freeze(abortSignal ? { abortSignal } : {});
  checkRead(read);
  const local = frameSource(source);
  const manifestRef = manifestReference(local);
  const pins = await validateReconstructionOptions(options);
  const summary = await replayReceiptEvidence(local, pins, read);
  checkRead(read);
  const { manifestDigest, catalogDigest, policy } = pins;
  return createReconstructionReceipt({ observerRef, evidenceRef, manifestRef, manifestDigest, catalogDigest, policy, summary }, pins);
}

/** No checkpoint, evidence label or trust configuration is taken from the receipt. */
export async function verifyReconstructionReceipt(
  bytes: Uint8Array,
  options: ReconstructionOptions,
  source: GlobalMerkleSource,
  { abortSignal }: HistoricalReadOptions = {},
): Promise<ReceiptVerification> {
  const read = Object.freeze(abortSignal ? { abortSignal } : {});
  checkRead(read);
  if (!source || (!source.archive && !source.partitions)) throw new HistoryError("MISSING_EVIDENCE", "Receipt verification requires independent evidence");
  const local = frameSource(source);
  const [pins, receipt] = await Promise.all([validateReconstructionOptions(options), decodeReconstructionReceipt(bytes, options)]);
  checkRead(read);
  checkReceiptPins(receipt, pins, local);
  const localSummary = await replayReceiptEvidence(local, pins, read);
  await checkReceiptFindings(receipt, localSummary, read);
  return Object.freeze({ status: "matched", receipt, localSummary });
}

export function checkReceiptPins(receipt: PortableReconstructionReceipt, pins: ReconstructionOptions, local: OrderedSource) {
  const { policy, expectedRoot, manifestDigest, catalogDigest } = pins;
  if (receipt.policy.scope.genesisHash !== policy.scope.genesisHash) throw new HistoryError("NETWORK_MISMATCH", "Receipt belongs to another network");
  if (!sameBytes(fieldBytes([policy]), fieldBytes([receipt.policy])))
    throw new HistoryError("INVALID_POLICY", "Receipt policy or scope differs from local requirements");
  if (receipt.manifestDigest !== manifestDigest || receipt.manifestRef !== manifestReference(local)) mismatch("receipt.manifest");
  if (receipt.catalogDigest !== catalogDigest) mismatch("receipt.catalog");
  if (!sameBytes(fieldBytes([receipt.summary.root]), fieldBytes([expectedRoot]))) mismatch("receipt.root");
  if (!local.progressDigest && receipt.summary.status !== "reconstructed")
    throw new HistoryError("MISSING_EVIDENCE", "Receipt requires authenticated partition findings");
}

export async function checkReceiptFindings(receipt: PortableReconstructionReceipt, localSummary: ReconstructionSummary, read: HistoricalReadOptions) {
  const commitment = await historicalCommitment(receipt.policy, receipt.manifestRef, receipt.manifestDigest, localSummary);
  checkRead(read);
  if (commitment !== receipt.commitmentDigest) throw new HistoryError("CONFLICTING_EVIDENCE", "Local evidence differs from the reconstruction claim");
}
