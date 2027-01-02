import { describe, expect, it } from "vitest";
import { assertTransactionLimits, getTransactionLimits, TransactionCompatibilityError, type TransactionVersion } from "../../src/transactions.js";

const usage = { wireBytes: 1232, accountCount: 64, signatureCount: 12, instructionCount: 64 };

describe("transaction limits", () => {
  it("defaults to frozen v0 limits and isolates tighter policies", () => {
    const baseline = getTransactionLimits();
    expect(Object.isFrozen(baseline)).toBe(true);
    expect(baseline).toEqual({
      version: 0,
      maxWireBytes: 1232,
      maxAccounts: 64,
      maxSignatures: 12,
      maxInstructions: 64,
      maxAccountsPerInstruction: 255,
      maxComputeUnits: 1_400_000,
      maxLoadedAccountsDataBytes: 67_108_864,
      defaultHeapBytes: 32_768,
      maxHeapBytes: 262_144,
      addressLookupTables: true,
    });
    expect(getTransactionLimits(1)).toEqual({ ...baseline, version: 1, maxWireBytes: 4096, addressLookupTables: false });
    expect(getTransactionLimits(0, 1000).maxWireBytes).toBe(1000);
    expect(getTransactionLimits()).toBe(baseline);
    expect(() => assertTransactionLimits(usage, 0, 1000)).toThrowError(
      expect.objectContaining({
        code: "TRANSACTION_TOO_LARGE",
        details: { version: 0, field: "wireBytes", actual: 1232, allowed: 1000 },
      }),
    );
  });

  it.each([
    [0, 1232],
    [1, 4096],
  ] as const)("enforces the v%i byte boundary inclusively", (version, max) => {
    for (const wireBytes of [max - 1, max]) assertTransactionLimits({ ...usage, wireBytes }, version);
    expect(() => assertTransactionLimits({ ...usage, wireBytes: max + 1 }, version)).toThrowError(expect.objectContaining({ code: "TRANSACTION_TOO_LARGE" }));
    expect(() => getTransactionLimits(version, max + 1)).toThrowError(TransactionCompatibilityError);
  });

  it.each([
    ["accountCount", 65, "ACCOUNT_LIMIT_EXCEEDED"],
    ["signatureCount", 13, "SIGNATURE_LIMIT_EXCEEDED"],
    ["instructionCount", 65, "INSTRUCTION_LIMIT_EXCEEDED"],
  ] as const)("checks %s independently of bytes", (field, actual, code) => {
    expect(() => assertTransactionLimits({ ...usage, [field]: actual }, 1)).toThrowError(
      expect.objectContaining({
        code,
        details: { version: 1, field, actual, allowed: actual - 1 },
      }),
    );
  });

  it.each([NaN, -1, 0.5, Infinity])("refuses invalid numeric input %s", (value) => {
    expect(() => assertTransactionLimits({ ...usage, signatureCount: value })).toThrowError(TransactionCompatibilityError);
    expect(() => getTransactionLimits(0, value)).toThrowError(TransactionCompatibilityError);
  });

  it.each(["legacy", "1", null, -1, 2])("does not silently coerce or downgrade %s", (version) => {
    expect(() => getTransactionLimits(version as TransactionVersion)).toThrowError(expect.objectContaining({ code: "UNSUPPORTED_TRANSACTION_VERSION" }));
  });
});
