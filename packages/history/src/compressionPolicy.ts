import { compressionSettings, prefixLimit, storedFrame, type ArchiveCompression } from "./compression.js";
import { assertWithinLimit, resolveVerificationLimits } from "./limits.js";
import { encodeHistoricalArchive, type ArchiveOptions } from "./archive.js";
import { encodeHistoricalRecord } from "./canonical.js";
import type { HistoricalRecord } from "./types.js";
import { HistoryError } from "./errors.js";

/** Each archive part is one bounded batch. Choose raw on ties or excessive expansion. */
export function compressionProfile(records: readonly (HistoricalRecord | Uint8Array)[], options: Omit<ArchiveOptions, "compression">) {
  const limits = resolveVerificationLimits(options.limits);
  assertWithinLimit("maxBatchRecords", records.length, limits);
  const { ratio } = compressionSettings(undefined, options.maxExpansionRatio);
  const frames: Uint8Array[] = [];
  let raw = 0,
    packed = 0,
    previous: Uint8Array = new Uint8Array();
  for (const record of records) {
    if (options.abortSignal?.aborted) throw new HistoryError("ABORTED", "Compression interrupted");
    const frame = record instanceof Uint8Array ? record : encodeHistoricalRecord(record, limits);
    assertWithinLimit("maxRecordBytes", frame.length, limits);
    assertWithinLimit("maxBatchBytes", raw - frames.length * 4 + frame.length, limits);
    raw += frame.length + 4;
    if (Number.isFinite(packed)) {
      try {
        packed += storedFrame(frame, previous, true, ratio).payload.length + 12;
      } catch (error) {
        if (!(error instanceof HistoryError) || error.code !== "LIMIT_EXCEEDED") throw error;
        packed = Infinity;
      }
    }
    frames.push(new Uint8Array(frame));
    previous = frames[frames.length - 1]!.subarray(0, prefixLimit);
  }
  const compression: ArchiveCompression = packed < raw ? "prefix-rle" : "none";
  return { compression, rawBytes: raw, compressedBytes: Number.isFinite(packed) ? packed : null, frames };
}
export function encodeAdaptiveArchive(records: readonly (HistoricalRecord | Uint8Array)[], options: Omit<ArchiveOptions, "compression">) {
  const { frames, compression } = compressionProfile(records, options);
  return encodeHistoricalArchive(frames, { ...options, compression });
}
