import { type Init, type Mut, type Pubkey, type Signer,
  type SystemProgram, type u64, require } from "typehelm";

export interface Player {
  owner: Pubkey;
  xp: u64;
  claimed: boolean;
}

export enum RewardError {
  WrongOwner = "Only the player can claim XP",
  AlreadyClaimed = "This player already claimed the reward",
}

export function initialize(owner: Mut<Signer>,
  state: Init<Player>, systemProgram: SystemProgram): void {
  state.create(owner, ["reward", owner.key]);
  state.owner = owner.key;
  state.xp = 0n;
  state.claimed = false;
}

export function claim(owner: Signer, state: Mut<Player>): void {
  require(state.owner === owner.key, RewardError.WrongOwner);
  require(!state.claimed, RewardError.AlreadyClaimed);
  state.xp += 100n;
  state.claimed = true;
}
