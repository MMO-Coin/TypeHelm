import { test, expect, open, run, checkStorage } from "./driver.js";

for (const version of [0, 1] as const) {
  test(`v${version} accepted without acknowledgement stays pending offline, then reconciles`, async ({ page, context, lab }) => {
    await open(page);
    await run(page, "start", version, "accepted");
    await open(page);
    expect(await run(page, "inspect", version)).toBe("reconcile-submitting");
    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    expect(await run(page, "resume", version)).toBe("pending");
    expect(await run(page, "inspect", version)).toBe("reconcile-unknown");
    await checkStorage(page, lab);
    await context.setOffline(false);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(true);
    lab.ledger.visible = false;
    expect(await run(page, "resume", version)).toBe("pending");
    await open(page);
    lab.ledger.visible = true;
    expect(await run(page, "resume", version)).toBe("completed");
    expect(await run(page, "inspect", version)).toBe("verify-receipt-confirmed");
    expect(await run(page, "resume", version)).toBe("completed");
    expect(new Set(lab.ledger.reads)).toEqual(new Set(lab.ledger.packets.keys()));
    expect(lab.ledger).toMatchObject({ sends: 1, approvals: 1, signatures: 1 });
  });
}
