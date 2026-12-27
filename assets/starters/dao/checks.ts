it("counts each member once and requires a majority", async () => {
  await refused("finalize");
  await run("yes");
  await refused("no");
  expect(state().For).toBe(2n);
  advance(20);
  await run("finalize");
  expect(state().Result).toBe("Passed");
  await refused("finalize");
});
it("closes a split vote without approval", async () => {
  await run("no");
  advance(20);
  await refused("yes");
  await run("finalize");
  expect(state().Result).toBe("Declined");
});
