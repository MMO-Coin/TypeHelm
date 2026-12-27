it("enforces the sponsored amount and lock, then returns principal plus reward", async () => {
  await refused("stake", 1);
  await run("stake", 1000000);
  expect(state().Status).toBe("Locked");
  await refused("stake", 1000000);
  await refused("redeem");
  advance(10);
  const before = t.balance(user.address);
  await run("redeem");
  expect(t.balance(user.address) - before).toBe(1045000n);
  expect(state().Status).toBe("Redeemed");
  await refused("redeem");
});
