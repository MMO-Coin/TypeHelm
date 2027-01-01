import { pin } from "./archive.js";
import { fieldBytes } from "./digest.js";
import { HistoryError } from "./errors.js";
import { checkTreeId, type MerkleRoot } from "./frontier.js";
import { resolveVerificationLimits } from "./limits.js";
import { checkedReceipt, type PortableReconstructionReceipt, type ReceiptLimits } from "./reconstructionReceipt.js";
import { reconstructionFields, type ReconstructionOptions } from "./reconstructionTypes.js";
import { sameBytes } from "./signatures.js";

export type ReceiptInput = PortableReconstructionReceipt | Uint8Array;
export type ComparisonStatus =
  | "matched"
  | "incomplete"
  | "different-scope"
  | "different-policy"
  | "different-manifest"
  | "root-mismatch"
  | "coverage-mismatch"
  | "evidence-conflict"
  | "insufficient-data";
export interface ReconstructionComparison {
  readonly basis: "roots" | "receipts";
  readonly status: ComparisonStatus;
  /** Counts submissions, never independent identities or votes. */
  readonly inputCount: number;
  readonly rootsMatch: boolean | null;
  readonly coverageCountsMatch: boolean | null;
}

function root(input: MerkleRoot) {
  const row = reconstructionFields(input, ["schemaVersion", "algorithm", "treeId", "contextHash", "leafCount", "hash"], "root");
  const result = pin(row as unknown as MerkleRoot);
  checkTreeId(result.treeId);
  return result;
}

/** Equal roots alone say nothing about coverage, verification or observer identity. */
export function compareReconstructionRoots(left: MerkleRoot, right: MerkleRoot): ReconstructionComparison {
  const a = root(left),
    b = root(right);
  const compatible = a.treeId === b.treeId && a.contextHash === b.contextHash;
  const rootsMatch = compatible ? a.leafCount === b.leafCount && a.hash === b.hash : null;
  return Object.freeze({
    basis: "roots",
    inputCount: 2,
    rootsMatch,
    coverageCountsMatch: null,
    status: !compatible ? "different-scope" : rootsMatch ? "matched" : "root-mismatch",
  });
}

type Context = Pick<ReconstructionOptions, "policy" | "manifestDigest"> & { readonly expectedRoot: MerkleRoot };
export function incompatibility(first: Context, others: readonly Context[]) {
  if (others.some((x) => x.expectedRoot.treeId !== first.expectedRoot.treeId || !sameBytes(fieldBytes([x.policy.scope]), fieldBytes([first.policy.scope]))))
    return "different-scope";
  if (others.some((x) => !sameBytes(fieldBytes([x.policy]), fieldBytes([first.policy])))) return "different-policy";
  if (others.some((x) => x.manifestDigest !== first.manifestDigest)) return "different-manifest";
  return null;
}

function classify(claims: PortableReconstructionReceipt[]): ReconstructionComparison {
  const inputCount = claims.length;
  const output = (status: ComparisonStatus, rootsMatch: boolean | null = null, coverageCountsMatch: boolean | null = null): ReconstructionComparison =>
    Object.freeze({ basis: "receipts", status, inputCount, rootsMatch, coverageCountsMatch });
  if (inputCount < 2) return output("insufficient-data");
  const first = claims[0]!;
  const contexts = claims.map(({ policy, manifestDigest, summary }) => ({ policy, manifestDigest, expectedRoot: summary.root }));
  const incompatible = incompatibility(contexts[0]!, contexts);
  if (incompatible) return output(incompatible);
  if (claims.some((x) => x.manifestRef !== first.manifestRef)) return output("different-manifest");
  const a = first.summary;
  const rootsMatch = claims.every(({ summary: b }) => b.root.hash === a.root.hash && b.root.leafCount === a.root.leafCount);
  const countsMatch = claims.every(
    ({ summary: b }) =>
      a.expectedRecords === b.expectedRecords &&
      a.retrievedRecords === b.retrievedRecords &&
      a.missingRecords === b.missingRecords &&
      a.readyRecords === b.readyRecords &&
      a.remainingRecords === b.remainingRecords &&
      a.disputedRecords === b.disputedRecords,
  );
  // Apply the same precedence to the whole set regardless of input order.
  let status: ComparisonStatus = "matched";
  if (claims.some((x) => x.summary.disputedRecords > 0n)) status = "evidence-conflict";
  else if (!countsMatch) status = "coverage-mismatch";
  else if (!rootsMatch) status = "root-mismatch";
  else if (a.expectedRecords === null) status = "insufficient-data";
  else if (claims.some((x) => x.summary.status !== "verified")) status = "incomplete";
  return output(status, rootsMatch, countsMatch);
}

/** Compare checksummed claims only. Independently verify each claim before relying on it. */
export function compareReconstructionReceipts(inputs: readonly ReceiptInput[], options?: ReceiptLimits): Promise<ReconstructionComparison>;
export function compareReconstructionReceipts(left: ReceiptInput, right: ReceiptInput, options?: ReceiptLimits): Promise<ReconstructionComparison>;
export async function compareReconstructionReceipts(
  first: ReceiptInput | readonly ReceiptInput[],
  second?: ReceiptInput | ReceiptLimits,
  options: ReceiptLimits = {},
) {
  const inputs: readonly ReceiptInput[] = Array.isArray(first) ? first : [first as ReceiptInput, second as ReceiptInput];
  const limits = Array.isArray(first) ? ((second as ReceiptLimits | undefined) ?? {}) : options;
  const { maxInFlightBytes } = resolveVerificationLimits(limits.verificationLimits);
  if (inputs.length > 64) throw new HistoryError("LIMIT_EXCEEDED", "Compare at most 64 receipts at a time");
  let bytes = 0;
  const batch: ReceiptInput[] = [];
  for (let i = 0; i < inputs.length; i++) {
    const input = Object.getOwnPropertyDescriptor(inputs, i)?.value;
    if (!input) throw new HistoryError("MISSING_EVIDENCE", "Missing observer receipt");
    if (input instanceof Uint8Array) bytes += Reflect.get(Uint8Array.prototype, "length", input);
    if (bytes > maxInFlightBytes) throw new HistoryError("LIMIT_EXCEEDED", "Receipt batch exceeds the in-flight byte limit");
    batch.push(input);
  }
  return classify(await Promise.all(batch.map((input) => checkedReceipt(input, limits))));
}
