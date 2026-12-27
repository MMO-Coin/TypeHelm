import { type AccountInfo, type Init, type Mut, type Pubkey, type Signer, type SystemProgram, type u64, close, currentSlot, require } from "typehelm";

// One funded offer per sponsor and staker. This is application staking, not validator delegation.
export interface Position {
  sponsor: Pubkey;
  staker: Pubkey;
  principal: u64;
  reward: u64;
  unlock: u64;
}

export function fund(sponsor: Mut<Signer>, position: Init<Position>, systemProgram: SystemProgram, staker: Pubkey, principal: u64, reward: u64): void {
  require(principal > 0n && reward > 0n && sponsor.key !== staker, "Invalid offer");
  position.create(sponsor, ["stake", sponsor.key, staker]);
  position.sponsor = sponsor.key;
  position.staker = staker;
  position.principal = principal;
  position.reward = reward;
  systemProgram.transfer(sponsor, position, reward);
}

export function stake(staker: Mut<Signer>, position: Mut<Position>, systemProgram: SystemProgram, amount: u64): void {
  require(position.staker === staker.key && position.unlock === 0n, "Offer unavailable");
  require(amount === position.principal, "Deposit the agreed principal");
  systemProgram.transfer(staker, position, amount);
  position.unlock = currentSlot() + 10n;
}

export function redeem(staker: Mut<Signer>, sponsor: Mut<AccountInfo>, position: Mut<Position>): void {
  require(position.staker === staker.key && position.sponsor === sponsor.key, "Wrong participant");
  require(position.unlock > 0n && currentSlot() >= position.unlock, "Position is locked");
  const payout = position.principal + position.reward;
  position.lamports -= payout;
  staker.lamports += payout;
  close(position, sponsor);
}

export function cancel(sponsor: Mut<Signer>, position: Mut<Position>): void {
  require(position.sponsor === sponsor.key && position.unlock === 0n, "Only the sponsor can cancel an unused offer");
  close(position, sponsor);
}
