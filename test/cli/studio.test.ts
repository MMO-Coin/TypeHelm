import { it, expect, afterAll } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { findWorkspace, scaffold } from "../../src/workspace.js";
import { studioInput } from "../../src/tools/studio-ledger.js";
import { startStudio } from "../../src/tools/studio.js";

const root = mkdtempSync(path.join(tmpdir(), "typehelm-studio-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("preserves precise integer inputs and rejects lossy or malformed values", () => {
  expect(studioInput("u64", "18446744073709551615")).toBe(18446744073709551615n);
  expect(studioInput("i8", "-128")).toBe(-128n);
  expect(studioInput({ option: "bool" }, "")).toBeNull();
  expect(studioInput("bool", "false")).toBe(false);
  for (const n of ["1e2", "256", "-1", "", "1.5"]) expect(() => studioInput("u8", n)).toThrow();
  expect(() => studioInput("bool", "0")).toThrow();
  expect(() => studioInput({ vec: "u64" }, "[9007199254740993]")).toThrow();
});

it("keeps application dev scripts and opts into local scenarios separately", () => {
  for (const template of ["amm", "counter", "escrow"] as const) {
    const dir = path.join(root, template);
    scaffold(dir, "demo", template);
    const { scripts } = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    expect(scripts.studio).toContain("dev demo");
    if (template === "amm") {
      expect(scripts.dev).toContain("app/server.ts");
      expect(scripts.studio).toContain("--app");
    } else if (template === "escrow") {
      expect(scripts.dev).toBe(scripts.studio);
      expect(scripts.dev).toContain("--app");
      expect(readFileSync(path.join(dir, "app/scenario.ts"), "utf8")).toContain('t.ix("make"');
    } else expect(scripts.dev).toBe("typehelm dev demo");
  }
});

it("simulates locally, records failures and reloads only compatible builds", async () => {
  const dir = path.join(root, "classic");
  scaffold(dir, "demo", "counter");
  renameSync(path.join(dir, "typehelm.json"), path.join(dir, "typesol.json"));
  const ws = findWorkspace(dir)!;
  const source = path.join(dir, "programs/demo.ts"),
    original = readFileSync(source, "utf8");
  const { url, close } = await startStudio(ws, "demo", { port: 0 });
  const read = async () => (await fetch(url + "/state")).json();
  async function waitFor(done: (s: any) => boolean) {
    for (let n = 0; n < 220; n++) {
      const s = await read();
      if (!s.busy && done(s)) return s;
      await delay(100);
    }
    throw Error("Studio timeout: " + (await read()).problem);
  }
  try {
    const s = await waitFor((s) => s.build === 1);
    expect(s.bytes).toBeGreaterThan(0);
    expect(s.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(await (await fetch(url)).text()).toContain("Live profiler");
    for (const file of ["studio.js", "studio.css"]) expect((await fetch(url + "/" + file)).status).toBe(200);
    expect((await fetch(url + "/target/deploy/demo-keypair.json")).status).toBe(404);
    const post = (data: object, origin = url) =>
      fetch(url + "/action", { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(data) });
    const command = async (payload: object) => {
      const { revision, session } = await read();
      const res = await post({ ...payload, session, revision });
      const data = await res.json();
      expect(res.status, data.error).toBe(200);
      return data;
    };
    const [alice, bob] = s.ledger.wallets;
    const init = { name: "initialize", op: "run", values: [], keys: [alice, "", ""], preset: false };
    expect((await post({ ...init, session: s.session, revision: s.revision }, "https://invalid.example")).status).toBe(403);
    expect((await post({ ...init, session: s.session, revision: s.revision, keys: ["invalid", "", ""] })).status).toBe(400);
    const first = await command(init);
    expect(first.history[0].ok).toBe(true);
    expect((await post({ ...init, session: s.session, revision: s.revision })).status).toBe(400);
    const counter = first.ledger.known.counter;
    const increment = { ...init, name: "increment", values: ["5"], keys: [alice, counter] };
    const run = async () => (await command(increment)).history[0];
    const before = await run();
    expect(before.units).toBeGreaterThan(0);
    expect(before.accounts.find((a: any) => a.key === counter).after.value.count).toBe("5");
    const denied = (await command({ ...increment, keys: [bob, counter] })).history[0];
    expect(denied.ok).toBe(false);
    expect(denied.failures.some((f: any) => f.name === "Unauthorized")).toBe(true);
    writeFileSync(source, original + "\nexport function invalid( {");
    await waitFor((s) => s.problem);
    expect((await read()).hash).toBe(s.hash);
    writeFileSync(source, original.replace("+= by;", "+= by + 1n;"));
    const updated = await waitFor((s) => s.build === 2);
    expect(updated.ledger.wallets).toEqual(s.ledger.wallets);
    expect(updated.hash).not.toBe(s.hash);
    expect(updated.delta).toBe(updated.bytes - s.bytes);
    const after = await run();
    expect(after.accounts.find((a: any) => a.key === counter).after.value.count).toBe("11");
    expect(after.delta).toBe(after.units - before.units);
    writeFileSync(source, original.replace("assertAtLeast", "checkMinimum"));
    await waitFor((s) => s.pending);
    writeFileSync(source, original);
    const restored = await waitFor((s) => s.build === 3);
    expect(restored.pending).toBe(false);
    expect(restored.ledger.wallets).toEqual(s.ledger.wallets);
    writeFileSync(source, original.replace("assertAtLeast", "checkMinimum"));
    await waitFor((s) => s.pending);
    const reset = await command({ op: "reset" });
    expect(reset.ledger.wallets).not.toEqual(s.ledger.wallets);
    expect(reset.build).toBe(4);
    expect(reset.history).toEqual([]);
    expect(BigInt((await command({ op: "advance" })).ledger.slot)).toBe(BigInt(reset.ledger.slot) + 5n);
  } finally {
    close();
  }
}, 120000);
