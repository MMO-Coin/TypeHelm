import { HistoryError } from "./errors.js";
import { compareRecordIdentity } from "./identity.js";
import type { VerificationLimits } from "./limits.js";
import {
  acceptedManifest,
  indexedPosition,
  lookupPosition,
  pageBinding,
  rangeAt,
  snapshotClaim,
  type RecordPosition,
  type ResolvedCoverage,
} from "./manifest.js";
import type { CanonicalRecordId } from "./types.js";

/** Works on an accepted inline snapshot or an authenticated paged one. */
export async function resolveRecordPosition(coverage: ResolvedCoverage, identity: CanonicalRecordId): Promise<RecordPosition> {
  return lookupPosition(coverage, identity);
}

/** Absolute positions stop at the first unresolved count. Count-only blocks reserve gaps. */
export async function resolveRecordIdentity(coverage: ResolvedCoverage, claim: RecordPosition): Promise<CanonicalRecordId> {
  const manifest = acceptedManifest(coverage);
  if (!claim || typeof claim !== "object") throw new HistoryError("INVALID_RECORD", "Expected a position");
  const { position, manifestRef } = snapshotClaim(claim);
  if (manifestRef !== manifest.manifestRef) throw new HistoryError("CONFLICTING_EVIDENCE", "Wrong manifest reference");
  if (position < 0n || position >= 1n << 64n || (coverage.status === "known" && position >= coverage.expectedRecords))
    throw new HistoryError("INVALID_RECORD", "Position outside manifest");
  const pages = pageBinding(coverage);
  if (pages && "at" in pages) return pages.at(position);
  const block = indexedPosition(coverage, position);
  if (!block) throw new HistoryError("MISSING_EVIDENCE", "Position lacks a complete identity index");
  const offset = position - block.startPosition;
  if (pages) return pages.identity(block.slot, offset);
  const range = rangeAt(manifest.ranges, block.slot);
  if (!("blocks" in range)) throw new HistoryError("MISSING_EVIDENCE", "Missing block");
  return range.blocks[Number(block.slot - range.startSlot)]!.identities![Number(offset)]!;
}

/** Search page boundaries, then search only within the selected page. */
export async function findOffset(
  key: CanonicalRecordId,
  count: number,
  size: number,
  page: (index: number) => Promise<readonly CanonicalRecordId[]>,
  limits: VerificationLimits,
  first: number,
) {
  let low = 0,
    high = count,
    mid = first;
  while (low < high) {
    const ids = await page(mid);
    if (compareRecordIdentity(ids[0]!, key, limits) > 0) high = mid;
    else if (compareRecordIdentity(ids[ids.length - 1]!, key, limits) < 0) low = mid + 1;
    else {
      let start = 0,
        end = ids.length;
      while (start < end) {
        const i = Math.floor((start + end) / 2);
        const order = compareRecordIdentity(ids[i]!, key, limits);
        if (!order) return BigInt(mid * size + i);
        if (order < 0) start = i + 1;
        else end = i;
      }
      break;
    }
    mid = low + Math.floor((high - low) / 2);
  }
  throw new HistoryError("CONFLICTING_EVIDENCE", "Identity absent from indexed block", { slot: key.slot });
}
