import { test, expect, open, run } from "./driver.js";

test("invalid wallet signatures stop in the browser", async ({ page, lab }) => {
  await open(page);
  lab.ledger.wrongSigner = true;
  expect(await run(page, "start", 1)).toBe("INVALID_SIGNATURE");
  expect(lab.ledger).toMatchObject({ sends: 0, signatures: 1 });
});

for (const stage of ["prepared", "approved"] as const) {
  test(`disconnect at ${stage} invalidates the old session`, async ({ page, lab }) => {
    await open(page);
    await run(page, "start", 1, stage);
    await page.evaluate(() => window.disconnect());
    await expect(page.locator("output")).toHaveText("WALLET_CHANGED");
    expect(lab.ledger).toMatchObject({ sends: 0, signatures: 0 });
    await open(page);
    expect(await run(page, "inspect", 1)).toBe("fresh-approval-awaiting-signatures");
    expect(await run(page, "resume", 1)).toBe("completed");
    expect(lab.ledger).toMatchObject({ sends: 1, signatures: 1, approvals: stage === "approved" ? 2 : 1 });
  });
}
for (const kind of ["chain", "account"] as const) {
  test(kind + " changes invalidate the wallet before delivery", async ({ page, lab }) => {
    await open(page);
    await run(page, "start", 1, kind === "chain" ? "approved" : "prepared");
    await page.evaluate((k) => window.change(k), kind);
    await expect(page.locator("output")).toHaveText("WALLET_CHANGED");
    expect(lab.ledger.sends).toBe(0);
  });
}
