import { type Init, type Mut, type Pubkey, type Signer, type SystemProgram, type u64, currentSlot, require } from "typehelm";

// Three members decide whether to approve a grant. This poll does not transfer funds.
export interface Proposal {
  chair: Pubkey;
  member: Pubkey;
  reviewer: Pubkey;
  deadline: u64;
  yes: u64;
  no: u64;
  final: boolean;
  approved: boolean;
}
export interface Ballot {
  voter: Pubkey;
  support: boolean;
}

export function propose(chair: Mut<Signer>, proposal: Init<Proposal>, systemProgram: SystemProgram, member: Pubkey, reviewer: Pubkey, id: u64): void {
  require(member !== reviewer && chair.key !== member && chair.key !== reviewer, "Members must be distinct");
  proposal.create(chair, ["proposal", chair.key, id]);
  proposal.chair = chair.key;
  proposal.member = member;
  proposal.reviewer = reviewer;
  proposal.deadline = currentSlot() + 20n;
}

export function vote(voter: Mut<Signer>, proposal: Mut<Proposal>, ballot: Init<Ballot>, systemProgram: SystemProgram, support: boolean): void {
  require(voter.key === proposal.member || voter.key === proposal.chair || voter.key === proposal.reviewer, "Not a member");
  require(currentSlot() < proposal.deadline && !proposal.final, "Voting closed");
  ballot.create(voter, ["ballot", proposal.key, voter.key]);
  ballot.voter = voter.key;
  ballot.support = support;
  if (support) proposal.yes += 1n;
  else proposal.no += 1n;
}

export function finalize(proposal: Mut<Proposal>): void {
  require(!proposal.final && currentSlot() >= proposal.deadline, "Wait until voting ends");
  proposal.final = true;
  proposal.approved = proposal.yes >= 2n;
}
