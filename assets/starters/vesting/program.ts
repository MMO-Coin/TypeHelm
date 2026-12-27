import { type Init, type Mut, type Pubkey, type Signer, type SystemProgram, type u64, currentSlot, mulDiv, require } from "typehelm";

export interface Grant {
  beneficiary: Pubkey;
  total: u64;
  start: u64;
  duration: u64;
  claimed: u64;
}

export function grant(funder: Mut<Signer>, schedule: Init<Grant>, systemProgram: SystemProgram, beneficiary: Pubkey, amount: u64, duration: u64): void {
  require(amount > 0n && duration > 0n, "Use a positive amount and duration");
  schedule.create(funder, ["grant", funder.key, beneficiary]);
  schedule.beneficiary = beneficiary;
  schedule.start = currentSlot();
  schedule.total = amount;
  schedule.duration = duration;
  systemProgram.transfer(funder, schedule, amount);
}

export function claim(beneficiary: Mut<Signer>, schedule: Mut<Grant>): void {
  require(beneficiary.key === schedule.beneficiary, "Only the beneficiary can claim");
  const elapsed = currentSlot() - schedule.start;
  const vested = elapsed >= schedule.duration ? schedule.total : mulDiv(schedule.total, elapsed, schedule.duration);
  require(vested > schedule.claimed, "No new lamports have vested");
  const payment = vested - schedule.claimed;
  schedule.claimed = vested;
  schedule.lamports -= payment;
  beneficiary.lamports += payment;
}
