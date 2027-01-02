import { test, expect, open, run, checkStorage, setup } from "./driver.js";

for (const version of [0, 1] as const) {
  for (const stage of ["prepared", "approved"] as const) {
    test(`v${version} reload after ${stage} requires a new review`, async ({ page, lab }) => {
      await open(page);
      await run(page, "start", version, stage);
      const before = await checkStorage(page, lab);
      await page.reload();
      await expect(page.locator("output")).toHaveText("ready");
      expect(await run(page, "inspect", version)).toBe("fresh-approval-awaiting-signatures");
      expect(await checkStorage(page, lab)).toBe(before);
      expect(lab.ledger.sends).toBe(0);
      expect(await run(page, "resume", version)).toBe("completed");
      expect(lab.ledger.approvals).toBe(stage === "prepared" ? 1 : 2);
      expect(lab.ledger.signatures).toBe(1);
      expect(lab.ledger.sends).toBe(1);
    });
  }
  for (const stage of ["signed", "accepted"] as const) {
    test(`v${version} browser restart after ${stage}`, async ({ playwright, browserName, baseURL }, info) => {
      const lab = await setup();
      const profile = info.outputPath("profile");
      const launch = () => playwright[browserName].launchPersistentContext(profile, { baseURL, headless: true });
      const first = await launch();
      try {
        const page = first.pages()[0] ?? (await first.newPage());
        await lab.connect(page);
        await open(page);
        await run(page, "start", version, stage);
        await checkStorage(page, lab);
        expect(lab.ledger.signatures).toBe(1);
        expect(lab.ledger.sends).toBe(stage === "accepted" ? 1 : 0);
      } finally {
        await first.close();
      }
      const second = await launch();
      try {
        const page = second.pages()[0] ?? (await second.newPage());
        await lab.connect(page);
        await open(page);
        const inspecting = performance.now();
        const inspected = await run(page, "inspect", version);
        const inspectMs = performance.now() - inspecting;
        const events = await page.evaluate(() => window.storageEvents);
        info.annotations.push({ type: "cold-open", description: JSON.stringify(events.filter((e) => e.phase === "open")) });
        expect(events.filter((e) => e.phase === "open").map((e) => e.result)).toEqual(["ok"]);
        expect(inspected).toBe(stage === "accepted" ? "reconcile-submitting" : "fresh-approval-signed");
        const resuming = performance.now();
        expect(await run(page, "resume", version)).toBe("completed");
        info.annotations.push({ type: "recovery", description: JSON.stringify({ inspectMs, resumeMs: performance.now() - resuming }) });
        expect(lab.ledger.sends).toBe(1);
        expect(lab.ledger.packets.size).toBe(1);
        expect(lab.ledger.approvals).toBe(stage === "accepted" ? 1 : 2);
        expect(lab.ledger.signatures).toBe(stage === "accepted" ? 1 : 2);
        await checkStorage(page, lab);
      } finally {
        await second.close();
      }
    });
  }
}

test("shutdown with a submitting write in flight preserves the signed checkpoint", async ({ playwright, browserName, baseURL }, info) => {
  const lab = await setup();
  const launch = () => playwright[browserName].launchPersistentContext(info.outputPath("interrupted"), { baseURL, headless: true });
  const first = await launch();
  try {
    const page = await first.newPage();
    await lab.connect(page);
    await open(page);
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const req = put.call(this, value, key);
        if (String(value).includes("submitting"))
          req.addEventListener("success", () => {
            // Keep the write transaction active until the browser exits.
            const hold = () => {
              this.count().onsuccess = hold;
            };
            hold();
            document.querySelector("output")!.textContent = "writing";
          });
        return req;
      };
      void window.run("start", 0);
    });
    await expect(page.locator("output")).toHaveText("writing");
  } finally {
    await first.close();
  }
  expect(lab.ledger.sends).toBe(0);
  const second = await launch();
  try {
    const page = await second.newPage();
    await lab.connect(page);
    await open(page);
    expect(await run(page, "inspect")).toBe("fresh-approval-signed");
    expect(await run(page, "resume")).toBe("completed");
    expect(lab.ledger).toMatchObject({ sends: 1, approvals: 2 });
  } finally {
    await second.close();
  }
});
