import { sealCoverageEnvelope, stale } from "./checkpoint.js";
import type { Coverage } from "./coverage.js";
import { stateOf, type Entry } from "./coverageState.js";
import { buildCursor, findings, type CoverageCursor, type CoverageCursorOptions } from "./cursor.js";
import { HistoryError } from "./errors.js";
import { isHash32 } from "./identity.js";
import { assertWithinLimit } from "./limits.js";
import { indexedPosition, directoryBinding } from "./manifest.js";
import { CoveragePartitions } from "./partitions.js";

export interface CoverageCheckpoint {
  readonly schemaVersion: 1;
  /** Store publication sequence, independent of the cursor's finding revisions. */
  readonly generation: bigint;
  readonly previousDigest: string | null;
  readonly digest: string;
  readonly cursor: CoverageCursor;
}

export interface Image {
  head: CoverageCheckpoint;
  entries: Map<bigint, Entry>;
}

function json(value: unknown) {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
}

function payload(generation: bigint, previousDigest: string | null, cursor: CoverageCursor, entries: ReadonlyMap<bigint, Entry>, limit: number) {
  // Charge rows before concatenation, so a large live tracker cannot cause
  // an unbounded stringify before the checkpoint byte limit is enforced.
  const prefix = json({ generation, previousDigest, cursor }).slice(0, -1) + ',"entries":[';
  const chunks = [prefix];
  let size = prefix.length + 2;
  const positions = [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const row of findings(positions, entries)) {
    const text = (chunks.length > 1 ? "," : "") + json(row);
    size += text.length;
    if (size > limit)
      throw new HistoryError("LIMIT_EXCEEDED", "Coverage checkpoint exceeds byte limit", { field: "maxCheckpointBytes", allowed: limit, actual: size });
    chunks.push(text);
  }
  return chunks.join("") + "]}";
}

function decimal(value: unknown) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) >= 1n << 64n) stale("Invalid checkpoint integer");
  return BigInt(value);
}
function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
export async function bindEntry(tracker: Coverage, p: bigint, entry: Entry) {
  const directory = directoryBinding(tracker.expected);
  if (!directory) return;
  const location = await directory.locate(p);
  if (!location.indexed) stale("Unindexed directory position");
  entry.location = location;
}
export function parseEntry(row: unknown, tracker: Coverage, start: bigint, end: bigint, prior: bigint): [bigint, Entry] {
  if (!Array.isArray(row) || row.length !== 10) stale("Invalid checkpoint finding");
  const [raw, rev, frame, verified, disputed, blocked, execution, parent, previous, transactions] = row;
  const position = decimal(raw),
    revision = decimal(rev);
  if (position <= prior || position < start || position >= end || (!directoryBinding(tracker.expected) && !indexedPosition(tracker.expected, position)))
    stale("Unexpected checkpoint position");
  if (!revision || !digest(frame) || typeof verified !== "boolean" || typeof disputed !== "boolean" || typeof blocked !== "boolean")
    stale("Invalid checkpoint record");
  if (execution !== "unknown" && execution !== "failed" && execution !== "successful") stale("Invalid checkpoint execution");
  if (verified && (disputed || execution === "failed" || (tracker.policy.requireExecutionEvidence && execution !== "successful")))
    stale("Inconsistent verification finding");
  if ((previous !== null && !isHash32(previous)) || (transactions !== null && !digest(transactions))) stale("Invalid checkpoint block evidence");
  if (revision === 1n && (verified || disputed || blocked || execution !== "unknown" || parent !== null || previous !== null || transactions !== null))
    stale("Invalid initial revision");
  return [
    position,
    {
      revision,
      digest: frame,
      verified,
      disputed,
      blocked,
      execution,
      ...(parent === null ? {} : { parentSlot: decimal(parent) }),
      ...(previous === null ? {} : { previousBlockhash: previous }),
      ...(transactions === null ? {} : { transactionsHash: transactions }),
    },
  ];
}

export async function decodeImage(tracker: Coverage, options: CoverageCursorOptions, envelope: { payload: string; digest: string }): Promise<Image> {
  let saved;
  try {
    saved = JSON.parse(envelope.payload);
  } catch {
    stale("Malformed checkpoint payload");
  }
  if (!saved || !Array.isArray(saved.entries)) stale("Missing coverage entries");
  const { limits } = stateOf(tracker);
  assertWithinLimit("maxIntervals", saved.entries.length, limits);
  const generation = decimal(saved.generation),
    previousDigest = saved.previousDigest;
  if (!generation || (generation === 1n ? previousDigest !== null : !digest(previousDigest))) stale("Invalid checkpoint lineage");
  const part = new CoveragePartitions(tracker.expected, options.partitionCount).partition(options.partitionId);
  const entries = new Map<bigint, Entry>();
  let prior = -1n;
  for (const row of saved.entries) {
    const [position, entry] = parseEntry(row, tracker, part.startPosition, part.startPosition + part.expectedRecords, prior);
    if (directoryBinding(tracker.expected)) await bindEntry(tracker, position, entry);
    entries.set(position, entry);
    prior = position;
  }
  // Recompute every cursor field from the saved findings under the live
  // manifest, policy and trust configuration. Never copy saved counters.
  const cursor = await buildCursor(tracker, options, undefined, entries);
  if (payload(generation, previousDigest, cursor, entries, limits.maxCheckpointBytes) !== envelope.payload)
    stale("Noncanonical checkpoint or changed verification context");
  return { head: Object.freeze({ schemaVersion: 1, generation, previousDigest, digest: envelope.digest, cursor }), entries };
}

function checkSuccessor(before: Entry, after: Entry | undefined) {
  if (
    !after ||
    after.digest !== before.digest ||
    after.revision < before.revision ||
    (before.disputed && !after.disputed) ||
    (before.blocked && !after.blocked) ||
    (before.verified && !after.verified && !after.disputed && after.execution !== "failed") ||
    (before.execution !== "unknown" && before.execution !== after.execution && !after.disputed) ||
    (!after.disputed &&
      (["transactionsHash", "previousBlockhash", "parentSlot"] as const).some((key) => before[key] !== undefined && before[key] !== after[key])) ||
    (after.revision === before.revision &&
      (Object.keys({ ...before, ...after }) as (keyof Entry)[]).some((key) => key !== "location" && before[key] !== after[key]))
  )
    stale("Checkpoint would discard previously committed findings");
}

export async function prepareImage(tracker: Coverage, options: CoverageCursorOptions, prior: Image | null) {
  const state = stateOf(tracker);
  const part = new CoveragePartitions(tracker.expected, options.partitionCount).partition(options.partitionId);
  const entries = new Map<bigint, Entry>();
  for (const [p, entry] of state.entries) {
    if (p < part.startPosition || p >= part.startPosition + part.expectedRecords) continue;
    // Even the digest alone takes 64 ASCII bytes. Bound the working copy
    // before hashing it, then enforce exact encoded lengths below.
    assertWithinLimit("maxCheckpointBytes", (entries.size + 1) * 64, state.limits);
    entries.set(p, { ...entry });
  }
  if (prior) for (const [p, entry] of prior.entries) checkSuccessor(entry, entries.get(p));
  const cursor = await buildCursor(tracker, options, undefined, entries);
  if (prior && cursor.operationId === prior.head.cursor.operationId) return { head: prior.head, bytes: null };
  const generation = (prior?.head.generation ?? 0n) + 1n;
  if (generation >= 1n << 64n) stale("Checkpoint generation exhausted");
  const previousDigest = prior?.head.digest ?? null;
  const text = payload(generation, previousDigest, cursor, entries, state.limits.maxCheckpointBytes);
  const { bytes, digest } = await sealCoverageEnvelope(text, state.limits);
  return { head: Object.freeze({ schemaVersion: 1 as const, generation, previousDigest, digest, cursor }), bytes };
}
