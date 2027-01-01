import { HistoryError } from "./errors.js";
import { assertCount, assertWithinLimit, defaultVerificationLimits, positiveLimits, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { reconstructionFields } from "./reconstructionTypes.js";

const MiB = 1024 * 1024;

export const defaultReconstructionLimits = Object.freeze({
  maxCatalogBytes: MiB,
  maxManifestPageBytes: MiB,
  maxActiveManifestPages: 2,
  maxArchiveParts: 10_000,
  maxActiveImports: 1,
  maxPendingBatches: 2,
  maxReceiptBytes: 256 * 1024,
  maxUnresolvedRanges: 65_536,
});

export type ReconstructionLimit = keyof typeof defaultReconstructionLimits;
export type ReconstructionLimits = Readonly<Record<ReconstructionLimit, number>>;

function invalid(field: string): never {
  throw new HistoryError("INVALID_LIMIT", "Invalid reconstruction limit: " + field, { field });
}

/** Host settings only. A count cap never grants an additional byte allowance. */
export function resolveReconstructionLimits(
  overrides: Partial<ReconstructionLimits> = {},
  verification: Partial<VerificationLimits> = defaultVerificationLimits,
): ReconstructionLimits {
  return checkedLimits(overrides, resolveVerificationLimits(verification));
}

function checkedLimits(overrides: Partial<ReconstructionLimits>, host: VerificationLimits) {
  const limits = positiveLimits(defaultReconstructionLimits, overrides, "reconstruction");
  if (limits.maxActiveImports > limits.maxArchiveParts) invalid("maxActiveImports");
  // Leave space for one decoded record per importer alongside resident metadata.
  // Pending batches share the remaining bytes and may need to wait for space.
  if (reconstructionReservation(limits, host) > BigInt(host.maxInFlightBytes)) invalid("maxInFlightBytes");
  return limits;
}

export function reconstructionReservation(limits: ReconstructionLimits, host: VerificationLimits): bigint {
  return (
    BigInt(limits.maxCatalogBytes) +
    BigInt(limits.maxManifestPageBytes) * BigInt(limits.maxActiveManifestPages) +
    BigInt(limits.maxReceiptBytes) +
    BigInt(host.maxRecordBytes) * BigInt(limits.maxActiveImports)
  );
}

export function assertReconstructionLimit(
  field: ReconstructionLimit,
  actual: number | bigint,
  limits: ReconstructionLimits = defaultReconstructionLimits,
): void {
  if (typeof field !== "string" || !Object.hasOwn(defaultReconstructionLimits, field)) invalid(String(field));
  const allowed = limits && Object.getOwnPropertyDescriptor(limits, field)?.value;
  if (!Number.isSafeInteger(allowed) || allowed <= 0) invalid(field);
  assertCount(field, actual, "Expected a nonnegative reconstruction count");
  if (actual > allowed) throw new HistoryError("LIMIT_EXCEEDED", "Reconstruction limit exceeded: " + field, { field, actual, allowed });
}

/** Bytes that will coexist after the proposed allocation. Include scratch and evidence buffers exactly once. */
export interface ReconstructionBuffers {
  readonly catalogBytes: number | bigint;
  readonly manifestPageBytes: readonly (number | bigint)[];
  readonly importBytes: readonly (number | bigint)[];
  readonly pendingBatchBytes: readonly (number | bigint)[];
  readonly receiptBytes: number | bigint;
  readonly otherBytes: number | bigint;
}

/** Check the complete working set before allocation, including queued batches. */
export function assertReconstructionBudget(
  buffers: ReconstructionBuffers,
  limits: ReconstructionLimits = defaultReconstructionLimits,
  verification: VerificationLimits = defaultVerificationLimits,
): void {
  const host = resolveVerificationLimits(verification);
  const caps = checkedLimits(limits, host);
  const { catalogBytes, receiptBytes, otherBytes, manifestPageBytes, importBytes, pendingBatchBytes } = reconstructionFields(
    buffers,
    ["catalogBytes", "receiptBytes", "otherBytes", "manifestPageBytes", "importBytes", "pendingBatchBytes"],
    "buffers",
  ) as unknown as ReconstructionBuffers;
  assertReconstructionLimit("maxCatalogBytes", catalogBytes, caps);
  assertReconstructionLimit("maxReceiptBytes", receiptBytes, caps);
  assertWithinLimit("maxInFlightBytes", otherBytes, host);
  let total = BigInt(catalogBytes) + BigInt(receiptBytes) + BigInt(otherBytes);
  function charge(values: readonly (number | bigint)[], field: ReconstructionLimit, check: (bytes: number | bigint) => void) {
    if (!Array.isArray(values)) throw new HistoryError("INVALID_RECORD", "Expected buffer sizes", { field });
    assertReconstructionLimit(field, values.length, caps);
    for (let i = 0; i < values.length; ++i) {
      const size = Object.getOwnPropertyDescriptor(values, i)?.value;
      check(size);
      total += BigInt(size);
    }
  }
  charge(manifestPageBytes, "maxActiveManifestPages", (size) => assertReconstructionLimit("maxManifestPageBytes", size, caps));
  charge(importBytes, "maxActiveImports", (size) => assertWithinLimit("maxInFlightBytes", size, host));
  charge(pendingBatchBytes, "maxPendingBatches", (size) => assertWithinLimit("maxBatchBytes", size, host));
  assertWithinLimit("maxInFlightBytes", total, host);
}
