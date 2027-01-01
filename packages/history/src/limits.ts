import { HistoryError } from "./errors.js";

const MiB = 1024 * 1024;
export const defaultPhysicalPageBytes = 64 * 1024;

/** Host configuration. All byte limits refer to decoded bytes. */
export const defaultVerificationLimits = Object.freeze({
  maxIdentifierBytes: 4096,
  maxRecordBytes: MiB,
  maxBatchRecords: 100,
  maxBatchBytes: 4 * MiB,
  maxInFlightBytes: 8 * MiB,
  maxActivePartitions: 8,
  maxActiveSegments: 32,
  maxIntervals: 65_536,
  maxCheckpointBytes: MiB,
  maxConcurrency: 2,
});

export type VerificationLimit = keyof typeof defaultVerificationLimits;
export type VerificationLimits = Readonly<Record<VerificationLimit, number>>;

function invalid(field: string, kind = "verification"): never {
  throw new HistoryError("INVALID_LIMIT", "Invalid " + kind + " limit: " + field, { field });
}

function validateLimit(field: string, value: number, kind: string) {
  if (!Number.isSafeInteger(value) || value <= 0) invalid(field, kind);
}

/** Validate host overrides without executing getters or accepting inherited settings. */
export function positiveLimits<K extends string>(defaults: Record<K, number>, overrides: Partial<Record<K, number>>, kind: string) {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) invalid("limits", kind);
  const proto = Object.getPrototypeOf(overrides);
  if (proto !== Object.prototype && proto !== null) invalid("limits", kind);

  const limits = { ...defaults };
  for (const key of Reflect.ownKeys(overrides)) {
    if (typeof key !== "string" || !Object.hasOwn(limits, key)) invalid(String(key), kind);
    const descriptor = Object.getOwnPropertyDescriptor(overrides, key);
    if (!descriptor || !("value" in descriptor)) invalid(key, kind);
    validateLimit(key, descriptor.value, kind);
    limits[key as K] = descriptor.value;
  }
  return Object.freeze(limits);
}

/** Only the host chooses limits. Never merge archive metadata into this configuration. */
export function resolveVerificationLimits(overrides: Partial<VerificationLimits> = {}): VerificationLimits {
  const limits = positiveLimits(defaultVerificationLimits, overrides, "verification");
  if (limits.maxIdentifierBytes > limits.maxRecordBytes) invalid("maxIdentifierBytes");
  if (limits.maxRecordBytes > limits.maxBatchBytes) invalid("maxRecordBytes");
  if (limits.maxBatchBytes > limits.maxInFlightBytes) invalid("maxBatchBytes");
  if (limits.maxCheckpointBytes > limits.maxInFlightBytes) invalid("maxCheckpointBytes");
  return limits;
}

export function assertCount(field: string, actual: number | bigint, message = "Expected a nonnegative integer"): void {
  if ((typeof actual !== "bigint" && !Number.isSafeInteger(actual)) || actual < 0) throw new HistoryError("INVALID_RECORD", message, { field });
}

/** Check a count or declared byte length before allocating. Big integers stay exact. */
export function assertWithinLimit(field: VerificationLimit, actual: number | bigint, limits: VerificationLimits = defaultVerificationLimits): void {
  if (typeof field !== "string" || !Object.hasOwn(defaultVerificationLimits, field)) invalid(String(field));
  const allowed = limits[field];
  validateLimit(field, allowed, "verification");
  assertCount(field, actual);
  if (actual > allowed) throw new HistoryError("LIMIT_EXCEEDED", "Verification limit exceeded: " + field, { field, actual, allowed });
}

/** Check the raw identifier envelope. Scheme-specific validation belongs to the reader. */
export function assertIdentifierBytes(bytes: unknown, limits: VerificationLimits = defaultVerificationLimits): asserts bytes is Uint8Array {
  if (!ArrayBuffer.isView(bytes) || !(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new HistoryError("INVALID_IDENTITY", "Expected nonempty identifier bytes", { field: "bytes" });
  }
  assertWithinLimit("maxIdentifierBytes", bytes.byteLength, limits);
}
