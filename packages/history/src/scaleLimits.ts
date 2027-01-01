import { HistoryError } from "./errors.js";
import { assertCount, assertWithinLimit, defaultPhysicalPageBytes, positiveLimits } from "./limits.js";
import { reconstructionReservation, resolveReconstructionLimits } from "./reconstructionLimits.js";
import { reconstructionFields } from "./reconstructionTypes.js";
import { streamingProfiles } from "./streaming.js";

const MiB = 1024 * 1024;

export interface ScaleLimits {
  readonly maxPhysicalPageBytes: number;
  readonly maxTemporaryBytes: number;
  readonly diskReserveBytes: number;
}

/** Internal benchmark policy. RAM selects existing stream budgets and an independent RSS ceiling. */
export function resolveScaleLimits(profileMiB: number, overrides: Partial<ScaleLimits> = {}) {
  if (!Number.isSafeInteger(profileMiB) || !Object.hasOwn(streamingProfiles, profileMiB))
    throw new HistoryError("INVALID_LIMIT", "Unsupported RAM profile", { field: "profileMiB" });
  const verification = streamingProfiles[profileMiB as keyof typeof streamingProfiles];
  const reconstruction = resolveReconstructionLimits({}, verification);
  const limits = positiveLimits(
    {
      maxPhysicalPageBytes: defaultPhysicalPageBytes,
      maxTemporaryBytes: verification.maxInFlightBytes / 4,
      diskReserveBytes: 1024 * MiB,
    },
    overrides,
    "scale",
  );
  if (limits.maxPhysicalPageBytes > reconstruction.maxManifestPageBytes)
    throw new HistoryError("INVALID_LIMIT", "Physical page exceeds the page limit", { field: "maxPhysicalPageBytes" });
  const reserved = reconstructionReservation(reconstruction, verification);
  if (reserved + BigInt(limits.maxPhysicalPageBytes) + BigInt(limits.maxTemporaryBytes) > BigInt(verification.maxInFlightBytes))
    throw new HistoryError("INVALID_LIMIT", "Page and scratch leave too little room for reconstruction", { field: "maxTemporaryBytes" });
  return Object.freeze({ profileMiB, maxRssBytes: profileMiB * MiB, verification, reconstruction, limits });
}

interface ScaleBuffers {
  readonly pageBytes: number | bigint;
  readonly temporaryBytes: number | bigint;
  /** All other live bytes including previously loaded pages, batches and metadata. */
  readonly residentBytes: number | bigint;
}

/** Check the proposed allocation before reading a page or growing a scratch buffer. */
export function assertScaleBudget(buffers: ScaleBuffers, profileMiB: number, overrides: Partial<ScaleLimits> = {}) {
  const { limits, verification } = resolveScaleLimits(profileMiB, overrides);
  const { pageBytes, temporaryBytes, residentBytes } = reconstructionFields(
    buffers,
    ["pageBytes", "temporaryBytes", "residentBytes"],
    "buffers",
  ) as unknown as ScaleBuffers;
  function check(field: keyof ScaleLimits, actual: number | bigint) {
    assertCount(field, actual);
    const allowed = limits[field];
    if (actual > allowed) throw new HistoryError("LIMIT_EXCEEDED", "Scale limit exceeded: " + field, { field, actual, allowed });
  }
  check("maxPhysicalPageBytes", pageBytes);
  check("maxTemporaryBytes", temporaryBytes);
  assertCount("residentBytes", residentBytes);
  assertWithinLimit("maxInFlightBytes", BigInt(residentBytes) + BigInt(pageBytes) + BigInt(temporaryBytes), verification);
}
