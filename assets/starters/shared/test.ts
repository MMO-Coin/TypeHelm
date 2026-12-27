import { beforeEach, expect, it } from "vitest";
import { testProgram, type TestProgram } from "typehelm/testing";
import { getTransactionDecoder, getTransactionEncoder, signTransaction, type KeyPairSigner } from "@solana/kit";
import { client, engine } from "../app/engine.ts";
import { scenario } from "../app/scenario.ts";

let user: KeyPairSigner, t: TestProgram;
let session: ReturnType<typeof engine>;
let demo: Awaited<ReturnType<typeof scenario>>;
beforeEach(async () => {
  t = await testProgram("__PROGRAM__", import.meta.url);
  user = await t.wallet();
  demo = await scenario(t, user.address);
  session = engine(t, user.address, demo.actions);
});
const state = () => demo.snapshot();
const advance = (slots: number) => session.advance(slots);
const run = (key: string, ...numbers: number[]) => session.prepare(key, numbers.map(String), user);
async function refused(key: string, ...numbers: number[]) {
  const before = state();
  await expect(run(key, ...numbers)).rejects.toThrow(/transaction failed/);
  expect(state()).toEqual(before);
}

it("signs the generated instruction outside the server and consumes it once", async () => {
  expect(client.address).toBe(t.programId);
  if ("claim" in demo.actions) advance(20);
  const [key, first] = Object.entries(demo.actions)[0];
  const tx = await session.prepare(key, Object.values(first.fields).map(String));
  if (!("unsigned" in tx)) throw Error("Expected a wallet request");
  const signed = await signTransaction([user.keyPair], getTransactionDecoder().decode(Buffer.from(tx.unsigned, "base64")));
  const wire = Buffer.from(getTransactionEncoder().encode(signed)).toString("base64");
  expect(session.submit(wire).units).toBeGreaterThan(0n);
  expect(() => session.submit(wire)).toThrow("Transaction changed");
});
it("refuses unsigned and altered wallet responses", async () => {
  const [key, first] = Object.entries(demo.actions)[0];
  const build = async () => {
    const tx = await session.prepare(key, Object.values(first.fields).map(String));
    if (!("unsigned" in tx)) throw Error("Expected a wallet request");
    return tx.unsigned;
  };
  const before = state();
  const unsigned = await build();
  expect(() => session.submit(unsigned)).toThrow();
  const altered = Buffer.from(await build(), "base64");
  altered[altered.length - 1] ^= 1;
  expect(() => session.submit(altered.toString("base64"))).toThrow("Transaction changed");
  expect(state()).toEqual(before);
});
it("rejects unknown instructions and values outside u64 before signing", async () => {
  await expect(run("constructor")).rejects.toThrow("Unknown instruction");
  for (const [key, spec] of Object.entries(demo.actions)) {
    const args = Object.values(spec.fields).map(String);
    await expect(session.prepare(key, [...args, "1"])).rejects.toThrow("inputs");
    if (args.length) await expect(session.prepare(key, ["18446744073709551616", ...args.slice(1)])).rejects.toThrow("u64");
  }
});
