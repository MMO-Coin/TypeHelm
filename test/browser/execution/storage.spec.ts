import { test, expect, open, run, checkStorage } from "./driver.js";

test("denied IndexedDB never falls back to memory", async ({ page, lab }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", {
      get() {
        throw new DOMException("Denied", "SecurityError");
      },
    });
  });
  await open(page);
  expect(await run(page, "start")).toBe("JOURNAL_UNAVAILABLE");
  expect(lab.ledger).toMatchObject({ sends: 0, approvals: 0, signatures: 0 });
  expect(await page.evaluate(() => window.storageEvents.some((e) => e.result === "denied"))).toBe(true);
});

test("quota failure preserves the pending record", async ({ page, lab }) => {
  await open(page);
  await run(page, "start", 0, "accepted");
  await open(page);
  const raw = await checkStorage(page, lab);
  await page.evaluate(() => {
    IDBObjectStore.prototype.put = () => {
      throw new DOMException("Quota reached", "QuotaExceededError");
    };
  });
  expect(await run(page, "resume")).toBe("JOURNAL_UNAVAILABLE");
  expect(await page.evaluate(() => window.storageEvents.some((e) => e.result === "quota"))).toBe(true);
  expect(await checkStorage(page, lab)).toBe(raw);
  await open(page);
  expect(await run(page, "resume")).toBe("completed");
  expect(lab.ledger.sends).toBe(1);
});

test("an aborted submitting write prevents delivery even after put succeeds", async ({ page, lab }) => {
  await open(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const result = put.call(this, value, key);
      if (String(value).includes("submitting")) result.addEventListener("success", () => this.transaction.abort());
      return result;
    };
  });
  expect(await run(page, "start")).toBe("JOURNAL_UNAVAILABLE");
  expect(lab.ledger).toMatchObject({ sends: 0, signatures: 1 });
  await open(page);
  expect(await run(page, "inspect")).toBe("fresh-approval-signed");
  expect(await run(page, "resume")).toBe("completed");
  expect(lab.ledger).toMatchObject({ sends: 1, approvals: 2 });
});

test("a blocked upgrade times out and the pending row survives the upgrade", async ({ context, page, lab }) => {
  await open(page);
  await run(page, "start", 0, "accepted");
  await open(page);
  const before = await checkStorage(page, lab);
  const blocker = await context.newPage();
  await open(blocker);
  await blocker.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("browser-operations");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const old = request.result;
          const upgrade = indexedDB.open("browser-operations", old.version + 1);
          window.release = () => old.close();
          upgrade.onblocked = () => resolve();
          upgrade.onerror = () => reject(upgrade.error);
          upgrade.onsuccess = () => {
            upgrade.result.close();
            document.querySelector("output")!.textContent = "upgraded";
          };
        };
      }),
  );
  expect(await run(page, "resume")).toBe("JOURNAL_UNAVAILABLE");
  expect(await page.evaluate(() => window.storageEvents.some((e) => e.result === "timeout" || e.result === "blocked"))).toBe(true);
  await blocker.evaluate(() => window.release());
  await expect(blocker.locator("output")).toHaveText("upgraded");
  expect(await checkStorage(page, lab)).toBe(before);
  expect(await run(page, "resume")).toBe("completed");
  expect(lab.ledger.sends).toBe(1);
});

test("deleting local history does not turn recovery into a new execution", async ({ page, lab }) => {
  await open(page);
  await run(page, "start", 1, "accepted");
  await open(page);
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase("browser-operations");
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      }),
  );
  expect(await run(page, "resume", 1)).toBe("recovery-required-missing");
  expect(await page.evaluate(() => window.readRow())).toBeNull();
  expect(lab.ledger).toMatchObject({ sends: 1, approvals: 1, signatures: 1 });
});

test("upgrading closes the stale connection and rejects reads", async ({ page, lab }) => {
  await open(page);
  await expect(page.evaluate(() => window.invalidateStore())).rejects.toThrow(/journal storage unavailable/i);
  const events = await page.evaluate(() => window.storageEvents);
  expect(events).toContainEqual(expect.objectContaining({ phase: "connection", result: "version-change" }));
  expect(events).toContainEqual(expect.objectContaining({ phase: "read", result: "invalidated" }));
  expect(lab.ledger.sends).toBe(0);
  expect(await run(page, "start")).toBe("completed");
});
