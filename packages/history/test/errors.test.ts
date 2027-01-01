import { expect, it } from "vitest";
import { HistoryError, type HistoryErrorCode } from "../src/index.js";

const codes = [
  "INVALID_RECORD",
  "INVALID_ARCHIVE",
  "ARCHIVE_INTEGRITY_MISMATCH",
  "INVALID_IDENTITY",
  "UNSUPPORTED_SCHEMA",
  "UNSUPPORTED_TRANSACTION_VERSION",
  "NETWORK_MISMATCH",
  "INVALID_SIGNATURE",
  "MISSING_EVIDENCE",
  "PROVIDER_UNAVAILABLE",
  "CONFLICTING_EVIDENCE",
  "INVALID_LIMIT",
  "LIMIT_EXCEEDED",
  "INVALID_MANIFEST",
  "INVALID_RECONSTRUCTION",
  "INVALID_POLICY",
  "STALE_CHECKPOINT",
  "INVALID_CHECKPOINT_STORE",
  "ABORTED",
] as const satisfies readonly HistoryErrorCode[];

it.each(codes)("preserves the error code %s and original cause", (code) => {
  const cause = new Error("source");
  const error = new HistoryError(code, "history", {}, { cause });
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({ name: "HistoryError", code, cause, message: "history", details: {} });
});

it("snapshots scalar context without losing large slot numbers", () => {
  const details = { field: "slot", slot: 2n ** 63n };
  const error = new HistoryError("INVALID_RECORD", "bad slot", details);
  details.slot = 1n;
  expect(error.details.slot).toBe(2n ** 63n);
  expect(Object.isFrozen(error.details)).toBe(true);
});
