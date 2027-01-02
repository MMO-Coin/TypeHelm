// Synthetic deployment. Policy-local credits and pause flags have no external privileges.
import {
  type Account,
  type AccountInfo,
  type FixedVec,
  type Hash,
  type HasOne,
  type Init,
  type Mut,
  type Pubkey,
  type Seeds,
  type Signer,
  type SystemProgram,
  type Vec,
  type u8,
  type u64,
  currentSlot,
  instructionData,
  programId,
  remainingAccounts,
  require,
  sha256,
} from "typesol";

export interface Policy {
  admin: Pubkey;
  binding: Hash;
  profile: u8;
  threshold: u64;
  delaySlots: u64;
  revoked: boolean;
  credited: u64;
  paused: boolean;
  members: FixedVec<Pubkey, 9>;
}

export interface Proposal {
  policy: Pubkey;
  digest: Hash;
  nonce: u64;
  expiresAtSlot: u64;
  votes: u64;
  readyAtSlot: u64;
  consumed: boolean;
  beneficiary: Pubkey;
  amount: u64;
}

export interface Approval {
  proposal: Pubkey;
  member: Pubkey;
  digest: Hash;
  slot: u64;
}

// The policy address commits to the entire configuration, including the
// administrator, genesis, ordered roster, version, generation and delay.
export function createPolicy(
  admin: Mut<Signer>,
  policy: Init<Policy>,
  systemProgram: SystemProgram,
  genesis: Hash,
  profile: u8,
  version: u64,
  generation: u64,
  threshold: u64,
  delaySlots: u64,
  members: Vec<Pubkey>,
): void {
  const data = instructionData();
  require(data.length === 77n + members.length * 32n, "invalid policy bytes");
  require((profile === 0n && members.length === 5n && threshold === 3n) ||
    (profile === 1n && members.length === 9n && threshold === 5n && delaySlots > 0n) ||
    (profile === 2n && members.length === 3n && threshold === 2n), "invalid policy");
  for (let i = 0n; i < members.length; i++) {
    for (let j = i + 1n; j < members.length; j++) require(members.get(i) !== members.get(j), "duplicate member");
  }
  const binding = sha256("typehelm:policy:v1", programId(), admin.key, data.slice(8n));
  policy.create(admin, ["policy", binding]);
  policy.admin = admin.key;
  policy.binding = binding;
  policy.profile = profile;
  policy.threshold = threshold;
  policy.delaySlots = delaySlots;
  policy.members.pushAll(members);
}

export function revokePolicy(admin: Signer, policy: HasOne<Seeds<Mut<Policy>, ["policy", "@policy.binding"]>, "admin">): void {
  require(!policy.revoked, "revoked policy");
  policy.revoked = true;
}

// Propose and execute carry exactly the same fixed-width operation payload.
// The execute ABI has two writable PDAs and one read-only, non-signing beneficiary.
function operation(policy: Account<Policy>, proposalKey: Pubkey): Hash {
  const data = instructionData();
  require(data.length === 65n, "invalid operation bytes");
  return sha256("typehelm:execute:v1", programId(), policy.key, proposalKey, "wwr", data.slice(8n));
}

export function propose(
  member: Signer,
  policy: Seeds<Account<Policy>, ["policy", "@policy.binding"]>,
  proposal: Init<Proposal>,
  funder: Mut<Signer>,
  systemProgram: SystemProgram,
  nonce: u64,
  expiresAtSlot: u64,
  action: u8,
  beneficiary: Pubkey,
  amount: u64,
): void {
  require(!policy.revoked, "revoked policy");
  require(policy.members.indexOf(member.key) >= 0n, "not a member");
  require((policy.profile === 2n && action === 1n && amount === 0n) || (policy.profile !== 2n && action === 0n && amount > 0n), "action forbidden");
  const slot = currentSlot();
  require(slot < expiresAtSlot && policy.delaySlots < expiresAtSlot - slot, "invalid expiry");
  proposal.create(funder, ["proposal", policy.key, nonce]);
  proposal.policy = policy.key;
  proposal.digest = operation(policy, proposal.key);
  proposal.nonce = nonce;
  proposal.expiresAtSlot = expiresAtSlot;
  proposal.beneficiary = beneficiary;
  proposal.amount = amount;
}

function active(policy: Account<Policy>, proposal: Account<Proposal>): void {
  require(!policy.revoked, "revoked policy");
  require(!proposal.consumed, "already executed");
  require(currentSlot() < proposal.expiresAtSlot, "expired proposal");
}

export function approve(
  member: Signer,
  policy: Seeds<Account<Policy>, ["policy", "@policy.binding"]>,
  proposal: HasOne<Seeds<Mut<Proposal>, ["proposal", "@policy", "@proposal.nonce"]>, "policy">,
  approval: Init<Approval>,
  funder: Mut<Signer>,
  systemProgram: SystemProgram,
  digest: Hash,
): void {
  active(policy, proposal);
  const data = instructionData();
  require(data.length === 40n && digest === proposal.digest, "wrong digest");
  require(policy.members.indexOf(member.key) >= 0n, "not a member");
  const slot = currentSlot();
  require(policy.delaySlots < proposal.expiresAtSlot - slot, "delay exceeds lifetime");
  // Init is exclusive. No instruction closes or reuses an approval PDA.
  approval.create(funder, ["approval", proposal.key, member.key]);
  approval.proposal = proposal.key;
  approval.member = member.key;
  approval.digest = digest;
  approval.slot = slot;
  proposal.votes += 1n;
  if (proposal.votes === policy.threshold) proposal.readyAtSlot = slot + policy.delaySlots;
}

export function execute(
  policy: Seeds<Mut<Policy>, ["policy", "@policy.binding"]>,
  proposal: HasOne<Seeds<Mut<Proposal>, ["proposal", "@policy", "@proposal.nonce"]>, "policy">,
  destination: AccountInfo,
  nonce: u64,
  expiresAtSlot: u64,
  action: u8,
  beneficiary: Pubkey,
  amount: u64,
): void {
  active(policy, proposal);
  require(proposal.votes >= policy.threshold, "approval threshold not met");
  require(currentSlot() >= proposal.readyAtSlot, "timelock active");
  require(!policy.isSigner &&
    !proposal.isSigner &&
    !destination.isSigner &&
    !destination.isWritable &&
    remainingAccounts().length === 0n, "changed privileges");
  require(destination.key === beneficiary && operation(policy, proposal.key) === proposal.digest, "changed operation");
  proposal.consumed = true;
  if (action === 1n) policy.paused = true;
  else policy.credited += amount;
}
