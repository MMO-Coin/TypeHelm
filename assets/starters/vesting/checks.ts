it("unlocks proportionally and releases the rounding remainder at maturity", async () => {
  await refused("claim");
  advance(5);
  await run("claim");
  expect(state().Claimed).toBe(250000n);
  await refused("claim");
  advance(15);
  await run("claim");
  expect(state().Claimed).toBe(1000003n);
  await refused("claim");
});
