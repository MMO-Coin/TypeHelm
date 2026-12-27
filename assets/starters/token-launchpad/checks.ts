it("respects the supply cap and price limit and pays the issuer atomically", async () => {
  const before = state()["Issuer balance"];
  await refused("buy", 10, 99999);
  await refused("buy", 1001, 20000000);
  expect(state()["Issuer balance"]).toBe(before);
  await run("buy", 10, 100000);
  expect(state()["Your tokens"]).toBe(10n);
  expect(state()["Issuer balance"] - before).toBe(100000n);
  expect(state().Remaining).toBe(990n);
  await refused("buy", 991, 20000000);
});
