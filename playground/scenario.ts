import type { TestProgram } from "../dist/testing.js";
import assert from "node:assert/strict";

export async function exercise(t: TestProgram, name: "counter" | "reward") {
  const owner = await t.wallet();
  const other = await t.wallet();
  const state = await t.pda(name, owner);
  const reward = name === "reward";
  const action = reward ? "claim" : "increment";
  const call = (signer: typeof owner) => t.send(signer, t.ix(action, {}, { owner: signer, state }));
  const read = async () => {
    const account = await t.account<{ owner: string; xp: bigint; count: bigint; claimed: boolean }>(reward ? "Player" : "Counter", state);
    assert.equal(account?.owner, owner.address, "Expected the original owner");
    return reward ? { xp: String(account!.xp), claimed: account!.claimed } : { count: String(account!.count) };
  };
  t.ok(await t.send(owner, t.ix("initialize", {}, { owner, state })));
  const before = await read();
  assert.deepEqual(before, reward ? { xp: "0", claimed: false } : { count: "0" });
  assert.equal(t.errorCode(await call(other)), 6000);
  assert.deepEqual(await read(), before);
  t.ok(await call(owner));
  const after = await read();
  assert(BigInt(after.xp ?? after.count!) > 0n, "The amount must increase");
  if (reward) {
    assert.equal(after.claimed, true);
    assert.equal(t.errorCode(await call(owner)), 6001);
    assert.deepEqual(await read(), after);
  }
  return { before, after };
}
