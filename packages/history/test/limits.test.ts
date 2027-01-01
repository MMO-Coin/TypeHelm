import { expect, it } from "vitest";
import {
  HistoryError,
  assertIdentifierBytes,
  assertWithinLimit,
  defaultVerificationLimits,
  resolveVerificationLimits,
  type VerificationLimit,
  type VerificationLimits,
} from "../src/index.js";

it("freezes independent budgets and leaves the host settings untouched", () => {
  const settings = { maxConcurrency: 1 };
  const limits = resolveVerificationLimits(settings);
  settings.maxConcurrency++;
  expect(limits).toEqual({ ...defaultVerificationLimits, maxConcurrency: 1 });
  expect(resolveVerificationLimits()).toEqual(defaultVerificationLimits);
  expect(Object.isFrozen(defaultVerificationLimits)).toBe(true);
  expect(Object.isFrozen(limits)).toBe(true);
  expect(limits.maxInFlightBytes).toBe(8 * 1024 * 1024);
  expect(limits.maxBatchRecords).toBe(100);
});

it.each(Object.keys(defaultVerificationLimits) as VerificationLimit[])("checks the inclusive %s bound before allocation", (field) => {
  const allowed = defaultVerificationLimits[field];
  assertWithinLimit(field, 0);
  assertWithinLimit(field, allowed);
  assertWithinLimit(field, BigInt(allowed));
  expect(() => assertWithinLimit(field, allowed + 1)).toThrowError(
    expect.objectContaining({
      code: "LIMIT_EXCEEDED",
      details: { field, actual: allowed + 1, allowed },
    }),
  );
  expect(() => resolveVerificationLimits({ [field]: 0 })).toThrow(HistoryError);
});

it("compares a declared u64 size without conversion to a number", () => {
  const actual = (1n << 64n) - 1n;
  expect(() => assertWithinLimit("maxBatchBytes", actual)).toThrowError(
    expect.objectContaining({
      code: "LIMIT_EXCEEDED",
      details: expect.objectContaining({ actual }),
    }),
  );
});

it.each([-1, -1n, 0.5, Number.NaN, Infinity, 2 ** 53, "1", null, undefined, true])("rejects malformed counts and configuration (%s)", (value) => {
  expect(() => resolveVerificationLimits({ maxConcurrency: value as number })).toThrowError(expect.objectContaining({ code: "INVALID_LIMIT" }));
  expect(() => assertWithinLimit("maxConcurrency", value as number)).toThrowError(expect.objectContaining({ code: "INVALID_RECORD" }));
});

it.each(
  [
    { maxIdentifierBytes: 2 ** 21 },
    { maxRecordBytes: 2 ** 23 },
    { maxBatchBytes: 2 ** 24 },
    { maxCheckpointBytes: 2 ** 24 },
    { maxBatchRecord: 1 },
    { constructor: 3 },
    JSON.parse('{"__proto__":{}}'),
    { [Symbol("x")]: 2 },
    Object.create({ maxConcurrency: 4 }),
    null,
    [],
    "limits",
  ].map((options) => ({ options })),
)("rejects inconsistent budgets and unexpected fields %#", ({ options }) => {
  expect(() => resolveVerificationLimits(options as VerificationLimits)).toThrowError(expect.objectContaining({ code: "INVALID_LIMIT" }));
});

it("does not evaluate settings getters", () => {
  const options = Object.defineProperty({}, "maxBatchRecords", {
    get: () => {
      throw new Error("getter ran");
    },
  });
  expect(() => resolveVerificationLimits(options)).toThrow(HistoryError);
});

it("fails closed for unknown counters and invalid budgets passed from JavaScript", () => {
  expect(() => assertWithinLimit("toString" as VerificationLimit, 1)).toThrow(HistoryError);
  expect(() => assertWithinLimit("maxIntervals", 0, { ...defaultVerificationLimits, maxIntervals: NaN })).toThrow(HistoryError);
});

it("accepts variable identifier lengths up to the configured maximum", () => {
  const limits = resolveVerificationLimits({ maxIdentifierBytes: 128 });
  for (const size of [1, 32, 64, 128]) assertIdentifierBytes(new Uint8Array(size), limits);
  expect(() => assertIdentifierBytes(new Uint8Array(129), limits)).toThrowError(expect.objectContaining({ code: "LIMIT_EXCEEDED" }));
});

it.each([new Uint8Array(), new Uint16Array(1), [], "id", null, { byteLength: 1 }, Object.create(Uint8Array.prototype)].map((value) => ({ value })))(
  "rejects invalid identifier bytes %#",
  ({ value }) => {
    expect(() => assertIdentifierBytes(value)).toThrowError(expect.objectContaining({ code: "INVALID_IDENTITY" }));
  },
);
