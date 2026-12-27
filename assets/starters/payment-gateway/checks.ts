it("settles the full amount exactly once", async () => {
  const before = state()["Merchant balance"];
  await refused("pay", 2499999);
  expect(state().Status).toBe("Due");
  await run("pay", 2500000);
  expect(state()["Merchant balance"] - before).toBe(2500000n);
  expect(state().Status).toBe("Paid");
  await refused("pay", 2500000);
});
