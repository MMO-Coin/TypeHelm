import { expect, it } from "vitest";
import { createTransactionCoordinator as create, resumeTransactionExecution } from "@typehelm/cli/execution";
import { transactionExample } from "../mmo-sdk.js";
import { cases, selected, checkMatrix } from "../../scripts/mmo-workloads.ts";

it("rejects skipped, missing and duplicate application scenarios", () => {
  const tap = cases.map((name, i) => "ok " + (i + 1) + " - " + name).join("\n") + "\n# fail 0\n# skipped 0";
  expect(selected(tap)).toEqual(cases);
  expect(() => selected(tap.replace("# skipped 0", "# skipped 1"))).toThrow();
  expect(() => selected(tap.replace(cases[0], cases[1]))).toThrow();
  expect(() => selected(tap.slice(tap.indexOf("\n")))).toThrow();
});

it("does not count the native oracle path as v0 coordinator success", () => {
  const rows = [0, 1].map((version) => ({
    version,
    tests: cases.length,
    events: [
      "buy",
      "sell",
      "deposit",
      "withdraw",
      "claim",
      "fund",
      "allocate",
      "launch-buy",
      "claim-opening",
      "refund",
      "rebate",
      "batch",
      "route",
      "settle-fees",
      "vest",
    ]
      .flatMap((action) => [
        { version, action, outcome: "completed", interrupted: action === "rebate" },
        { version, action, outcome: "rejected", interrupted: false },
      ])
      .concat({ version, action: "refresh-venues", outcome: "completed", interrupted: false }),
  }));
  expect(checkMatrix(rows)).toHaveLength(2);
  expect(() => checkMatrix(rows.slice(1))).toThrow();
  const first = rows[0].events;
  [first[0], first[1]] = [first[1], first[0]];
  expect(() => checkMatrix(rows)).toThrow();
  [first[0], first[1]] = [first[1], first[0]];
  const rebate = first.find((e) => e.interrupted)!;
  rebate.interrupted = false;
  expect(() => checkMatrix(rows)).toThrow();
  rebate.interrupted = true;
  first.at(-1)!.outcome = "rejected";
  expect(() => checkMatrix(rows)).toThrow();
});

it.each([0, 1] as const)("recovers v%i sponsor rebate when its landed signature reappears", async (version) => {
  const { options, control, approve, methods } = await transactionExample(version);
  const input = { ...options, operation: { ...options.operation, action: "rebate" }, submission: { ...options.submission, maxAttempts: 1 } };
  control.hide = true;
  const rebate = await create(input);
  expect(await rebate.execute(approve)).toBe("pending");
  const resumed = await resumeTransactionExecution(input, rebate.executionId);
  expect(await resumed.execute(approve)).toBe("pending");
  control.hide = false;
  expect(await resumed.reconcileExecution()).toBe("completed");
  expect(approve).toHaveBeenCalledOnce();
  expect(methods.sendTransaction).toHaveBeenCalledOnce();
});
