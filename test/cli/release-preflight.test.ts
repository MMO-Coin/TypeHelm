import path from "node:path";
import { describe, expect, it } from "vitest";
import { summarize } from "../../scripts/release-preflight.ts";

describe("local release evidence", () => {
  const root = process.cwd();
  const file = "test/example.test.ts";
  const passed = { name: path.join(root, file), status: "passed", assertionResults: [{ status: "passed" }] };
  const report = { success: true, testResults: [passed] };
  it("exposes totals without including local file paths", () => {
    expect(summarize(report, [file], root)).toEqual({ files: 1, passed: 1 });
  });
  it("requires the exact set of tests from the checkout", () => {
    expect(() => summarize(report, [file, "test/missing.test.ts"], root)).toThrow();
    expect(() => summarize({ ...report, testResults: [passed, passed] }, [file], root)).toThrow();
    expect(() => summarize({ ...report, success: false }, [file], root)).toThrow();
  });
  it("rejects empty, skipped and failed suites even on exit code zero", () => {
    for (const results of [[], [{ status: "pending" }], [{ status: "failed" }], [{ status: "todo" }]]) {
      expect(() => summarize({ ...report, testResults: [{ ...passed, assertionResults: results }] }, [file], root)).toThrow();
    }
  });
});
