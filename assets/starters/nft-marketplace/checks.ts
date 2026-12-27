it("checks price before delivering the only token and closing escrow", async () => {
  await refused("purchase", 1);
  expect(state()["In escrow"]).toBe(1n);
  await run("purchase", 5000000);
  expect(state().Collected).toBe(1n);
  expect(state().Status).toBe("Sold");
  await refused("purchase", 5000000);
});
