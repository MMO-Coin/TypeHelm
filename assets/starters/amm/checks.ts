it("enforces minimum output and preserves the product in both directions", async () => {
  const k = () => state()["Pool tokens"] * state()["Pool lamports"];
  const start = k();
  await refused("buy", 1000000, 1000);
  await refused("sell", 100, 200000);
  expect(k()).toBe(start);
  await run("buy", 1000000, 980);
  expect(state()["Your tokens"]).toBe(1987n);
  expect(k()).toBeGreaterThanOrEqual(start);
  const next = k();
  await run("sell", 100, 90000);
  expect(k()).toBeGreaterThanOrEqual(next);
  expect(state()["Your tokens"]).toBe(1887n);
});
