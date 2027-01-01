import { mismatch } from "./archive.js";
import { compareReconstructionReceipts, compareReconstructionRoots, incompatibility, type ComparisonStatus, type ReceiptInput } from "./comparison.js";
import { ready, type Entry } from "./coverageState.js";
import { HistoryError } from "./errors.js";
import { Frontier, type MerkleRoot } from "./frontier.js";
import { acceptedManifest } from "./manifest.js";
import { createMerkleBuilder } from "./merkle.js";
import { frameSource, partitionSource, type GlobalMerkleSource, type PartitionSummarySource } from "./orderedFrames.js";
import { checkRead } from "./partitionHeads.js";
import { CoveragePartitions } from "./partitions.js";
import { checkReceiptFindings, checkReceiptPins } from "./receiptVerification.js";
import { openPinned, replayReceiptEvidence, summarizeEvidence } from "./reconstruction.js";
import { validateReconstructionOptions } from "./reconstructionOptions.js";
import { checkedReceipt } from "./reconstructionReceipt.js";
import type { ReconstructionOptions } from "./reconstructionTypes.js";
import type { HistoricalReadOptions } from "./rpc.js";
import type { VerificationResult } from "./types.js";

export interface ComparisonEvidence<S = GlobalMerkleSource> {
  readonly source: S;
  readonly pins: ReconstructionOptions;
  /** When present, this claim must agree with its own authenticated source. */
  readonly receipt?: ReceiptInput;
}
export interface DifferenceOptions extends HistoricalReadOptions {
  /** Retain the first N differing positions. Always check the remainder. */
  readonly maxDifferences?: number;
}
export type DifferenceReason = "missing" | "record" | "readiness" | "disputed" | "execution" | "block" | "missing-evidence";
export interface PositionFinding {
  readonly digest: string;
  readonly address: ReturnType<CoveragePartitions["locate"]> | null;
  readonly ready: boolean | null;
  readonly disputed: boolean | null;
  readonly execution: VerificationResult["execution"] | null;
}
export interface ReconstructionDifference {
  readonly position: bigint;
  readonly reasons: readonly DifferenceReason[];
  readonly left: PositionFinding | null;
  readonly right: PositionFinding | null;
}
export interface DifferenceReport {
  readonly basis: "partitions" | "frames" | "roots" | "receipts";
  readonly status: ComparisonStatus;
  readonly localization: "positions" | "insufficient-data";
  readonly differences: readonly ReconstructionDifference[];
  readonly totalDifferences: bigint | null;
  readonly truncated: boolean;
}
type Input = ComparisonEvidence | ComparisonEvidence<PartitionSummarySource>;
type Prepared = Awaited<ReturnType<typeof prepare>>;
type Point = { position: bigint; digest: string; entry: Readonly<Entry> | undefined };

function unavailable(basis: DifferenceReport["basis"], status: ComparisonStatus): DifferenceReport {
  return Object.freeze({ basis, status, localization: "insufficient-data", differences: Object.freeze([]), totalDifferences: null, truncated: false });
}
function settings({ maxDifferences = 64, abortSignal }: DifferenceOptions) {
  if (!Number.isSafeInteger(maxDifferences) || maxDifferences < 1 || maxDifferences > 1024)
    throw new HistoryError("INVALID_LIMIT", "Expected 1 to 1024 reported differences");
  const read = Object.freeze(abortSignal ? { abortSignal } : {});
  checkRead(read);
  return { maxDifferences, read };
}
async function prepare({ source, pins, receipt }: Input, partitions: boolean) {
  if (!source || !pins) throw new HistoryError("MISSING_EVIDENCE", "Expected independent pins and evidence");
  const local = partitions ? partitionSource(source as PartitionSummarySource) : frameSource(source as GlobalMerkleSource);
  const [options, claim] = await Promise.all([validateReconstructionOptions(pins), receipt === undefined ? undefined : checkedReceipt(receipt, pins)]);
  if (claim) checkReceiptPins(claim, options, local);
  return { local, options, claim };
}

// The two streams retain one partition apiece. Only digests and small findings
// survive a step. No difference is returned until both final roots are checked.
async function stream(input: Prepared, partitions: boolean, read: HistoricalReadOptions) {
  const { local, options, claim } = input;
  const run = await openPinned(local, options, read);
  const { ordered, root } = run;
  const layout = local.settings && local.coverage ? new CoveragePartitions(local.coverage, local.settings.partitionCount) : null;
  const manifestRef = local.coverage ? acceptedManifest(local.coverage).manifestRef : null;
  const findings = { ready: 0n, disputed: 0n };
  function describe(point: Point | undefined): PositionFinding | null {
    if (!point) return null;
    const { entry, digest, position } = point;
    return Object.freeze({
      digest,
      address: layout && manifestRef ? layout.locate({ manifestRef, position }) : null,
      ready: entry ? ready(entry) : null,
      disputed: entry?.disputed ?? null,
      execution: entry?.execution ?? null,
    });
  }
  async function* points(): AsyncGenerator<Point, void> {
    if (partitions) {
      if (!ordered.entries) throw new HistoryError("MISSING_EVIDENCE", "Expected authenticated partition findings");
      const tree = new Frontier();
      for await (const { entry, position } of ordered.entries()) {
        if (tree.leafCount >= root.leafCount) mismatch("leafCount");
        if (ready(entry)) findings.ready++;
        if (entry.disputed) findings.disputed++;
        await tree.append(entry.digest, position);
        yield { position, digest: entry.digest, entry };
      }
      if (tree.leafCount !== root.leafCount || (await tree.finish(root)).snapshot.root.hash !== root.hash) mismatch("partitionRoot");
    } else {
      const builder = createMerkleBuilder(run.tree);
      for await (const item of ordered.frames(findings)) {
        if (builder.accumulator.leafCount >= root.leafCount) mismatch("leafCount");
        const { position, digest } = await builder.appendLeaf(item.bytes);
        if (position === undefined || (item.entry && (item.digest !== digest || item.position !== position))) mismatch("partitionFrame");
        yield { position, digest, entry: item.entry };
      }
      if (builder.accumulator.leafCount !== root.leafCount || (await builder.finish()).snapshot.root.hash !== root.hash) mismatch("globalRoot");
    }
    if (claim) await checkReceiptFindings(claim, summarizeEvidence(run, findings, null), read);
  }
  const iterator = points();
  async function next() {
    const step = await iterator.next();
    return step.done ? undefined : step.value;
  }
  return { next, close: () => iterator.return(), describe, confirm: ordered.confirm, complete: () => !!ordered.progressDigest && run.total === findings.ready };
}

function differences(a: Point | undefined, b: Point | undefined) {
  const reasons: DifferenceReason[] = [];
  const x = a?.entry,
    y = b?.entry;
  if (!a || !b) reasons.push("missing");
  else if (a.digest !== b.digest) reasons.push("record");
  if (x?.disputed || y?.disputed) reasons.push("disputed");
  if (x && y) {
    if (ready(x) !== ready(y)) reasons.push("readiness");
    if (x.execution !== y.execution) reasons.push(x.execution === "unknown" || y.execution === "unknown" ? "missing-evidence" : "execution");
    for (const key of ["transactionsHash", "parentSlot", "previousBlockhash"] as const) {
      if (x[key] === y[key]) continue;
      const reason = x[key] === undefined || y[key] === undefined ? "missing-evidence" : "block";
      if (!reasons.includes(reason)) reasons.push(reason);
    }
  } else if (a && b && (x || y)) reasons.push("missing-evidence");
  return reasons;
}

async function compare(
  left: Input,
  right: Input,
  basis: "frames" | "partitions",
  { read, maxDifferences }: ReturnType<typeof settings>,
): Promise<DifferenceReport> {
  const partitions = basis === "partitions";
  const [a, b] = await Promise.all([prepare(left, partitions), prepare(right, partitions)]);
  checkRead(read);
  const incompatible = incompatibility(a.options, [b.options]);
  if (incompatible) return unavailable(basis, incompatible);
  if (!a.options.manifestDigest) {
    // Standalone archives have ordinals but no authenticated manifest positions.
    for (const { local, options, claim } of [a, b]) {
      const result = await replayReceiptEvidence(local, options, read);
      if (claim) await checkReceiptFindings(claim, result, read);
    }
    const roots = compareReconstructionRoots(a.options.expectedRoot, b.options.expectedRoot);
    return unavailable(basis, roots.rootsMatch ? "insufficient-data" : "root-mismatch");
  }
  const limit = Math.min(maxDifferences, a.options.limits.maxUnresolvedRanges, b.options.limits.maxUnresolvedRanges);
  const l = await stream(a, partitions, read),
    r = await stream(b, partitions, read);
  let count = 0n,
    conflict = false,
    coverage = false,
    record = false,
    missingEvidence = false;
  const rows: ReconstructionDifference[] = [];
  try {
    let x = await l.next(),
      y = await r.next();
    while (x || y) {
      checkRead(read);
      const position = x && (!y || x.position < y.position) ? x.position : y!.position;
      const first = x?.position === position ? x : undefined;
      const second = y?.position === position ? y : undefined;
      const reasons = differences(first, second);
      if (reasons.length) {
        count++;
        conflict ||= reasons.includes("execution") || reasons.includes("block") || reasons.includes("disputed");
        coverage ||= reasons.includes("missing") || reasons.includes("readiness");
        record ||= reasons.includes("record");
        missingEvidence ||= reasons.includes("missing-evidence");
        if (rows.length < limit) rows.push(Object.freeze({ position, reasons: Object.freeze(reasons), left: l.describe(first), right: r.describe(second) }));
      }
      if (first) x = await l.next();
      if (second) y = await r.next();
    }
    await l.confirm();
    await r.confirm();
    checkRead(read);
  } finally {
    await l.close();
    await r.close();
  }
  let status: ComparisonStatus = "matched";
  if (conflict) status = "evidence-conflict";
  else if (coverage) status = "coverage-mismatch";
  else if (record) status = "root-mismatch";
  else if (missingEvidence) status = "insufficient-data";
  else if (!l.complete() || !r.complete()) status = "incomplete";
  return Object.freeze({
    basis,
    status,
    localization: "positions",
    totalDifferences: count,
    truncated: count > BigInt(rows.length),
    differences: Object.freeze(rows),
  });
}

/** Compare authenticated P1 findings and their pinned THMR roots without loading frames. */
export async function comparePartitionSummaries(
  left: ComparisonEvidence<PartitionSummarySource>,
  right: ComparisonEvidence<PartitionSummarySource>,
  options: DifferenceOptions = {},
): Promise<DifferenceReport> {
  return compare(left, right, "partitions", settings(options));
}

type DetailInput = ComparisonEvidence | MerkleRoot | ReceiptInput;
export async function listReconstructionDifferences(left: DetailInput, right: DetailInput, options: DifferenceOptions = {}): Promise<DifferenceReport> {
  const config = settings(options);
  if ("source" in left && "source" in right) return compare(left, right, "frames", config);
  if ("algorithm" in left && "algorithm" in right) return unavailable("roots", compareReconstructionRoots(left, right).status);
  if ("source" in left || "source" in right || "algorithm" in left || "algorithm" in right) return unavailable("frames", "insufficient-data");
  const claims = await compareReconstructionReceipts(left, right);
  checkRead(config.read);
  return unavailable("receipts", claims.status);
}
