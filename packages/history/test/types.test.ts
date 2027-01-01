import { expectTypeOf, it } from "vitest";
import type {
  CanonicalRecordId,
  CoverageExpectation,
  HistoricalRecord,
  HistoricalScope,
  HistoricalTransactionId,
  HistoryErrorCode,
  RecordStatus,
  VerificationPolicy,
  VerificationResult,
  VerificationLimits,
} from "../src/index.js";

it("requires an explicit scope and a manifest before reporting a known count", () => {
  expectTypeOf<HistoricalScope["commitment"]>().toEqualTypeOf<"finalized">();
  expectTypeOf<HistoricalScope["endSlotExclusive"]>().toEqualTypeOf<bigint>();
  expectTypeOf<Extract<CoverageExpectation, { status: "unknown" }>>().not.toHaveProperty("expectedRecords");
  expectTypeOf<Extract<CoverageExpectation, { status: "known" }>>().toMatchTypeOf<{ expectedRecords: bigint; manifestRef: string }>();
});

it("keeps wire identifiers, canonical identity and original evidence separate", () => {
  expectTypeOf<HistoricalTransactionId["transactionVersion"]>().toEqualTypeOf<"legacy" | number>();
  expectTypeOf<HistoricalTransactionId["bytes"]>().toEqualTypeOf<Uint8Array>();
  expectTypeOf<CanonicalRecordId["instructionPath"]>().toEqualTypeOf<readonly number[]>();
  expectTypeOf<HistoricalRecord["identity"]>().toEqualTypeOf<CanonicalRecordId>();
  expectTypeOf<HistoricalRecord["transactionBytes"]>().toEqualTypeOf<Uint8Array>();
});

it("preserves independent outcomes without exposing settlement decisions", () => {
  expectTypeOf<VerificationResult["policy"]>().toEqualTypeOf<VerificationPolicy>();
  expectTypeOf<VerificationResult["execution"]>().toEqualTypeOf<"successful" | "failed" | "unknown">();
  expectTypeOf<VerificationResult["coverage"]>().toEqualTypeOf<"complete" | "incomplete" | "unknown">();
  expectTypeOf<VerificationResult>().not.toHaveProperty("authorized");
  expectTypeOf<RecordStatus>().toEqualTypeOf<"missing" | "retrieved" | "verified" | "disputed">();
  expectTypeOf<string>().not.toExtend<HistoryErrorCode>();
  expectTypeOf<VerificationLimits["maxBatchBytes"]>().toEqualTypeOf<number>();
});
