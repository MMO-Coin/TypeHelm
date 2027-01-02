import { test as base, expect, type BrowserContext, type Page } from "@playwright/test";
import {
  generateKeyPairSigner,
  getTransactionDecoder,
  getTransactionEncoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  verifySignature,
  signBytes,
} from "@solana/kit";
import type { Action, Host, Stage } from "./app.js";

export { expect };
export const route = "/test/browser/execution/";

export async function setup() {
  const signer = await generateKeyPairSigner();
  const ledger = {
    sends: 0,
    approvals: 0,
    signatures: 0,
    visible: true,
    wrongSigner: false,
    signed: [] as string[],
    packets: new Map<string, string>(),
    reads: [] as string[],
  };
  // The wallet and RPC live in the test process. The private key never enters the page.
  const host: Host = {
    identity: async () => signer.address,
    async review() {
      ledger.approvals++;
    },
    async sign(bytes) {
      const tx = getTransactionDecoder().decode(Uint8Array.from(bytes));
      const key = ledger.wrongSigner ? await generateKeyPairSigner() : signer;
      const signature = await signBytes(key.keyPair.privateKey, tx.messageBytes);
      ledger.signatures++;
      const packet = Array.from(getTransactionEncoder().encode({ ...tx, signatures: { [signer.address]: signature } }));
      ledger.signed.push(Buffer.from(packet).toString("base64"));
      return packet;
    },
    async deliver(wire) {
      ledger.sends++;
      const tx = getTransactionDecoder().decode(Uint8Array.from(Buffer.from(wire, "base64")));
      const signature = tx.signatures[signer.address];
      if (!signature || !(await verifySignature(await getPublicKeyFromAddress(signer.address), signature, tx.messageBytes))) throw Error("Invalid transaction");
      const id = getSignatureFromTransaction(tx);
      ledger.packets.set(id, wire);
      return id;
    },
    async historyPacket(id) {
      ledger.reads.push(id);
      return ledger.visible ? (ledger.packets.get(id) ?? null) : null;
    },
  };
  async function connect(context: BrowserContext | Page) {
    for (const [name, fn] of Object.entries(host)) await context.exposeFunction(name, fn);
  }
  return { ledger, connect };
}

type Lab = Awaited<ReturnType<typeof setup>>;
export const test = base.extend<{ lab: Lab }>({
  lab: async ({ context }, use) => {
    const lab = await setup();
    await lab.connect(context);
    await use(lab);
  },
});
export async function open(page: Page) {
  page.on("pageerror", (error) => console.error(error.message));
  await page.goto(route);
  await expect(page.locator("output")).toHaveText("ready");
}
export async function run(page: Page, action: Action, version: 0 | 1 = 0, stop?: Stage) {
  const args = { action, version, stop };
  if (!stop) return page.evaluate(({ action, version }) => window.run(action, version), args);
  await page.evaluate(({ action, version, stop }) => {
    void window.run(action, version, stop).catch((error) => (document.querySelector("output")!.textContent = String(error)));
  }, args);
  await expect(page.locator("output")).toHaveText(stop);
  return stop;
}

export async function checkStorage(page: Page, lab: Lab) {
  const raw = await page.evaluate(() => window.readRow());
  expect(raw).toBeTruthy();
  expect(raw).not.toMatch(/privateKey|keyPair|secretKey|signedTransaction|messageBytes|wallet|wireBytes/i);
  for (const packet of lab.ledger.signed) expect(raw).not.toContain(packet);
  const contents = await page.evaluate(
    () =>
      new Promise<unknown[]>((resolve, reject) => {
        const request = indexedDB.open("browser-operations");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const names = Array.from(db.objectStoreNames);
          const rows = db.transaction("operations").objectStore("operations").getAll();
          rows.onsuccess = () => resolve([names, rows.result]);
          rows.onerror = () => reject(rows.error);
          db.close();
        };
      }),
  );
  expect(contents).toEqual([["operations"], [raw]]);
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  return raw;
}
