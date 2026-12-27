it("only spends earned XP and refuses a forged award", async () => {
  await refused("redeem", 4);
  await run("redeem", 2);
  expect(state().XP).toBe(100n);
  expect(state().Badges).toBe(2n);
  await refused("redeem", 2);
  const game = await t.wallet();
  const profile = await t.pda("profile", game, user);
  t.ok(await t.send(game, await client.enroll({ game, profile }, { player: user.address })));
  const award = async (who: typeof game) => t.send(who, await client.award({ game: who, profile }, { round: 1n }));
  const forged = await award(user);
  expect(() => t.ok(forged)).toThrow();
  t.ok(await award(game));
  const duplicate = await award(game);
  expect(() => t.ok(duplicate)).toThrow();
});
