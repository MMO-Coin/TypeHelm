// Synthetic deployment. The harness seeds trusted positions, claim records and market evidence.
// Only the original wallet can establish its mapping. There is no remap or close instruction.
import {
  type Account,
  type FixedVec,
  type Hash,
  type Init,
  type InstructionBytes,
  type Mut,
  type Pubkey,
  type Seeds,
  type Signer,
  type SystemProgram,
  type Vec,
  type u8,
  type u32,
  u64,
  currentSlot,
  instructionData,
  keccak256,
  merkleVerify,
  programId,
  require,
  sha256,
} from "typesol";
// Same wire layouts as proof-f2.ts, without importing its wallet-only entrypoints.
export interface ClaimRecord {
  authority: Pubkey;
  network: Hash;
  market: Hash;
  checkpoint: Hash;
  root: Hash;
  depth: u8;
  treeVersion: u8;
  claimed: boolean;
}

export interface MarketEvidence {
  marketId: u64;
  checkpointSequence: u64;
  policyVersion: u32;
  treeId: Hash;
  root: Hash;
  profile: u8;
  status: u8;
  validFromSlot: u64;
  validUntilSlot: u64;
}

export interface Ownership {
  origin: Pubkey;
  authority: Pubkey;
  binding: Hash;
  generation: u64;
  profile: u8;
  policyVersion: u64;
  guardian: Pubkey;
  delay: u64;
  members: FixedVec<Pubkey, 9>;
  sequence: u64;
  pending: boolean;
  destination: Pubkey;
  expiry: u64;
  readyAt: u64;
  votes: FixedVec<Pubkey, 9>;
}

export interface Position {
  ownership: Pubkey;
  principal: u64;
  shares: u64;
  rewards: u64;
  rewardSince: u64;
  refund: u64;
  vesting: u64;
  maturity: u64;
  rentRecipient: Pubkey;
  debitNonce: u64;
}

export function enrollV1(
  origin: Mut<Signer>,
  guardian: Signer,
  ownership: Init<Ownership>,
  systemProgram: SystemProgram,
  genesis: Hash,
  profile: u8,
  policyVersion: u64,
  delay: u64,
  members: Vec<Pubkey>,
): void {
  const data = instructionData();
  require(data.length === 61n + members.length * 32n, "invalid enrollment bytes");
  require((profile === 0n && delay === 0n && members.length === 0n) ||
    (profile === 1n && delay > 0n && members.length === 0n) ||
    (profile === 2n && delay > 0n && members.length === 9n), "invalid policy");
  require((profile === 1n) === (guardian.key !== origin.key), "wrong guardian");
  for (let i = 0n; i < members.length; i++) {
    require(members.get(i) !== origin.key, "owner is reviewer");
    for (let j = i + 1n; j < members.length; j++) require(members.get(i) !== members.get(j), "duplicate reviewer");
  }
  ownership.create(origin, ["ownership-v1", origin.key]);
  ownership.origin = origin.key;
  ownership.authority = origin.key;
  ownership.guardian = guardian.key;
  ownership.binding = sha256("typehelm:ownership:v1", programId(), origin.key, guardian.key, data.slice(8n));
  ownership.profile = profile;
  ownership.policyVersion = policyVersion;
  ownership.delay = delay;
  ownership.members.pushAll(members);
  ownership.destination = origin.key;
}

function scope(o: Account<Ownership>, binding: Hash, generation: u64): void {
  require(o.binding === binding, "wrong policy");
  require(o.generation === generation, "stale generation");
}

function authorized(o: Account<Ownership>, signer: Pubkey, binding: Hash, generation: u64): void {
  scope(o, binding, generation);
  require(signer === o.authority, "wrong authority");
}

function available(o: Account<Ownership>, destination: Pubkey, expires: u64): void {
  const slot = currentSlot();
  require(!o.pending || slot >= o.expiry, "migration pending");
  require(slot < expires, "expired migration");
  require(destination !== o.authority && (o.profile !== 1n || destination !== o.guardian) && o.members.indexOf(destination) < 0n, "invalid destination");
}

function clearPending(o: Mut<Ownership>): void {
  o.pending = false;
  o.destination = o.origin;
  o.expiry = 0n;
  o.readyAt = 0n;
  o.votes.clear();
}

function change(o: Mut<Ownership>, destination: Pubkey): void {
  o.authority = destination;
  o.generation += 1n;
  clearPending(o);
}

export function rotateV1(
  authority: Signer,
  destination: Signer,
  ownership: Seeds<Mut<Ownership>, ["ownership-v1", "@ownership.origin"]>,
  binding: Hash,
  generation: u64,
  expires: u64,
): void {
  authorized(ownership, authority.key, binding, generation);
  require(ownership.profile === 0n, "standard only");
  available(ownership, destination.key, expires);
  change(ownership, destination.key);
}

export function rotateProtectedV1(
  authority: Signer,
  guardian: Signer,
  destination: Signer,
  ownership: Seeds<Mut<Ownership>, ["ownership-v1", "@ownership.origin"]>,
  binding: Hash,
  generation: u64,
  expires: u64,
): void {
  authorized(ownership, authority.key, binding, generation);
  require(ownership.profile === 1n && guardian.key === ownership.guardian, "wrong guardian");
  available(ownership, destination.key, expires);
  change(ownership, destination.key);
}

// Sequence survives cancellation and expiry, so an old request or vote cannot be reused.
export function requestV1(
  initiator: Signer,
  ownership: Seeds<Mut<Ownership>, ["ownership-v1", "@ownership.origin"]>,
  binding: Hash,
  generation: u64,
  sequence: u64,
  destination: Pubkey,
  expires: u64,
): void {
  scope(ownership, binding, generation);
  require((ownership.profile === 1n && initiator.key === ownership.guardian) ||
    (ownership.profile === 2n && initiator.key === ownership.authority), "unauthorized request");
  require(sequence === ownership.sequence + 1n, "wrong sequence");
  available(ownership, destination, expires);
  const slot = currentSlot();
  require(ownership.delay < expires - slot, "delay exceeds lifetime");
  clearPending(ownership);
  ownership.sequence = sequence;
  ownership.destination = destination;
  ownership.expiry = expires;
  ownership.pending = true;
  if (ownership.profile === 1n) ownership.readyAt = slot + ownership.delay;
}

function pending(o: Account<Ownership>, digest: Hash): void {
  require(o.pending, "no migration");
  require(digest === sha256("typehelm:migration:v1", o.key, o.binding, o.generation, o.sequence, o.destination, o.expiry), "wrong migration");
}

export function reviewV1(member: Signer, ownership: Seeds<Mut<Ownership>, ["ownership-v1", "@ownership.origin"]>, digest: Hash): void {
  pending(ownership, digest);
  require(ownership.profile === 2n && ownership.members.indexOf(member.key) >= 0n, "not a reviewer");
  require(ownership.votes.indexOf(member.key) < 0n, "duplicate approval");
  const slot = currentSlot();
  require(slot < ownership.expiry && ownership.delay < ownership.expiry - slot, "delay exceeds lifetime");
  ownership.votes.push(member.key);
  if (ownership.votes.length === 5n) ownership.readyAt = slot + ownership.delay;
}

export function cancelV1(caller: Signer, ownership: Seeds<Mut<Ownership>, ["ownership-v1", "@ownership.origin"]>, digest: Hash): void {
  pending(ownership, digest);
  require(caller.key === ownership.authority || (ownership.profile === 1n && caller.key === ownership.guardian), "unauthorized cancellation");
  clearPending(ownership);
}

export function activateV1(destination: Signer, ownership: Seeds<Mut<Ownership>, ["ownership-v1", "@ownership.origin"]>, digest: Hash): void {
  pending(ownership, digest);
  require(destination.key === ownership.destination, "wrong destination");
  require(ownership.profile === 1n || (ownership.profile === 2n && ownership.votes.length >= 5n), "approval threshold not met");
  const slot = currentSlot();
  require(slot < ownership.expiry, "expired migration");
  require(slot >= ownership.readyAt, "migration delay");
  change(ownership, destination.key);
}

export function debitV1(
  authority: Signer,
  ownership: Seeds<Account<Ownership>, ["ownership-v1", "@ownership.origin"]>,
  position: Seeds<Mut<Position>, ["position-v1", "@ownership"]>,
  binding: Hash,
  generation: u64,
  nonce: u64,
  amount: u64,
): void {
  authorized(ownership, authority.key, binding, generation);
  require(position.ownership === ownership.key && position.debitNonce === nonce, "wrong position or nonce");
  require(amount > 0n && amount <= position.principal, "invalid debit");
  position.principal -= amount;
  position.debitNonce += 1n;
}

export interface MappedClaim {
  authority: Signer;
  ownership: Seeds<Account<Ownership>, ["ownership-v1", "@ownership.origin"]>;
  record: Seeds<Mut<ClaimRecord>, ["f1", "@ownership.origin"]>;
  evidence: Seeds<Account<MarketEvidence>, ["market-evidence", "@record"]>;
}

// Both encodings update the original record. The current signer never enters the historical leaf.
function consume(
  ownership: Account<Ownership>,
  record: Mut<ClaimRecord>,
  evidence: Account<MarketEvidence>,
  metadata: InstructionBytes,
  siblings: Vec<Hash>,
): void {
  require(record.authority === ownership.origin && !record.claimed, "unavailable claim");
  require(record.treeVersion === 1n && siblings.length === u64(record.depth) && siblings.length > 0n && siblings.length <= 64n, "invalid path");
  require(evidence.status === 1n && evidence.root === record.root, "invalid evidence");
  const slot = currentSlot();
  require(slot >= evidence.validFromSlot && slot < evidence.validUntilSlot, "inactive evidence");
  require(metadata.length >= 32n && metadata.length <= 4096n, "invalid metadata");
  if (evidence.profile === 0n) {
    require(metadata.isUtf8(), "invalid text");
    const leaf = keccak256(keccak256("F1-test", record.treeVersion, record.authority, record.network, record.market, record.checkpoint, metadata));
    require(merkleVerify(leaf, siblings, record.root), "invalid proof");
  } else {
    require(evidence.profile === 1n && metadata.readU32(0n) === 511n && u64(metadata.readU32(4n)) + 32n === metadata.length, "invalid binary");
    const digest = keccak256("TypeHelm-test:metadata:v1", metadata);
    const inner = keccak256(
      "TypeHelm-test:market-evidence:v1",
      record.treeVersion,
      programId(),
      record.authority,
      record.network,
      record.market,
      record.checkpoint,
      evidence.treeId,
      evidence.marketId,
      evidence.checkpointSequence,
      evidence.policyVersion,
      digest,
    );
    require(merkleVerify(keccak256(inner), siblings, record.root), "invalid proof");
  }
  record.claimed = true;
}

export function redeemV1(
  a: MappedClaim,
  binding: Hash,
  generation: u64,
  network: Hash,
  market: Hash,
  checkpoint: Hash,
  metadata: Vec<u8>,
  siblings: Vec<Hash>,
): void {
  authorized(a.ownership, a.authority.key, binding, generation);
  const data = instructionData();
  require(data.length === 152n + metadata.length + 32n * siblings.length, "invalid F1 frame");
  require(network === a.record.network && market === a.record.market && checkpoint === a.record.checkpoint, "wrong context");
  consume(a.ownership, a.record, a.evidence, data.slice(148n, 148n + metadata.length), siblings);
}

export function redeemCompactV1(
  a: MappedClaim,
  binding: Hash,
  generation: u64,
  marketId: u64,
  checkpointSequence: u64,
  policyVersion: u32,
  metadata: Vec<u8>,
  siblings: Vec<Hash>,
): void {
  authorized(a.ownership, a.authority.key, binding, generation);
  const data = instructionData();
  require(data.length === 76n + metadata.length + 32n * siblings.length, "invalid F2 frame");
  require(marketId === a.evidence.marketId &&
    checkpointSequence === a.evidence.checkpointSequence &&
    policyVersion === a.evidence.policyVersion, "wrong selectors");
  consume(a.ownership, a.record, a.evidence, data.slice(72n, 72n + metadata.length), siblings);
}
