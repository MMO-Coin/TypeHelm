import { test, expect, open, run } from "./driver.js";

test("two tabs racing the same operation sign and send once", async ({ page, context, lab }) => {
  const peer = await context.newPage();
  await Promise.all([open(page), open(peer)]);
  const outcomes = await Promise.all([run(page, "start"), run(peer, "start")]);
  expect(outcomes).toContain("completed");
  expect(outcomes.filter((x) => x === "OPERATION_ALREADY_BOUND" || x === "OPERATION_RECONCILIATION_REQUIRED")).toHaveLength(1);
  expect(lab.ledger).toMatchObject({ sends: 1, approvals: 1, signatures: 1 });
  expect(await run(peer, "resume")).toBe("completed");
  expect(lab.ledger.sends).toBe(1);
});

test("a stale tab cannot deliver after another tab replaces its unsigned attempt", async ({ page, context, lab }) => {
  await open(page);
  await run(page, "start", 1, "approved");
  const peer = await context.newPage();
  await open(peer);
  expect(await run(peer, "resume", 1)).toBe("completed");
  await page.evaluate(() => window.release());
  await expect(page.locator("output")).toHaveText("EXECUTION_ALREADY_ACTIVE");
  expect(lab.ledger.sends).toBe(1);
  expect(lab.ledger.packets.size).toBe(1);
});
