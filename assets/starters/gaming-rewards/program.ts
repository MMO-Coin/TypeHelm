import { type Init, type Mut, type Pubkey, type Signer, type SystemProgram, type u64, require } from "typehelm";

export interface Profile {
  game: Pubkey;
  player: Pubkey;
  xp: u64;
  round: u64;
  badges: u64;
}

export function enroll(game: Mut<Signer>, profile: Init<Profile>, systemProgram: SystemProgram, player: Pubkey): void {
  profile.create(game, ["profile", game.key, player]);
  profile.game = game.key;
  profile.player = player;
}

export function award(game: Signer, profile: Mut<Profile>, round: u64): void {
  require(game.key === profile.game, "Only the game can award XP");
  require(round === profile.round + 1n, "Round already credited or out of order");
  profile.round = round;
  profile.xp += 100n;
}

export function redeem(player: Signer, profile: Mut<Profile>, count: u64): void {
  require(player.key === profile.player, "Wrong player");
  require(count > 0n && count <= profile.xp / 100n, "Each badge costs 100 XP");
  profile.xp -= count * 100n;
  profile.badges += count;
}
