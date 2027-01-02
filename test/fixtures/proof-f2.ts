// Test-only verifier. The harness supplies trusted account snapshots. No instruction
// can install a root, change a policy or reset the shared F1 replay bit.
import {
  type Account,
  type Hash,
  type HasOne,
  type InstructionBytes,
  type Mut,
  type Pubkey,
  type Seeds,
  type Signer,
  type Vec,
  type u8,
  type u32,
  byteLength,
  currentSlot,
  instructionData,
  keccak256,
  merkleVerify,
  programId,
  require,
  u64,
} from "typesol";

// Keep this layout and PDA identical to the frozen F1 program.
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

export interface ProofAccounts {
  authority: Signer;
  record: HasOne<Seeds<Mut<ClaimRecord>, ["f1", "@authority"]>, "authority">;
  evidence: Seeds<Account<MarketEvidence>, ["market-evidence", "@record"]>;
}

function checkRecord(record: Account<ClaimRecord>, evidence: Account<MarketEvidence>, profile: u8, length: u64, depth: u64, frameBytes: u64): void {
  require(!record.claimed, "already claimed");
  require(evidence.status === 1n, "evidence not finalized");
  const slot = currentSlot();
  require(evidence.validFromSlot <= slot && slot < evidence.validUntilSlot, "inactive evidence");
  require(evidence.root === record.root, "wrong evidence root");
  require(evidence.profile === profile, "wrong profile");
  require(record.treeVersion === 1n, "wrong tree version");
  require(depth >= 1n && depth <= 64n && depth === u64(record.depth), "wrong depth");
  require(length >= 32n && length <= 4096n, "invalid metadata length");
  const data = instructionData();
  require(data.length === frameBytes + length + 32n * depth, "noncanonical proof");
}

function checkSelectors(evidence: Account<MarketEvidence>, marketId: u64, checkpointSequence: u64, policyVersion: u32): void {
  require(marketId === evidence.marketId, "wrong market id");
  require(checkpointSequence === evidence.checkpointSequence, "wrong checkpoint sequence");
  require(policyVersion === evidence.policyVersion, "wrong policy version");
}

function checkTags(record: Account<ClaimRecord>, network: Hash, market: Hash, checkpoint: Hash): void {
  require(network === record.network && market === record.market && checkpoint === record.checkpoint, "wrong context");
}

function textLeaf(record: Account<ClaimRecord>, metadata: string): Hash {
  return keccak256(keccak256("F1-test", record.treeVersion, record.authority, record.network, record.market, record.checkpoint, metadata));
}

function binaryLeaf(record: Account<ClaimRecord>, evidence: Account<MarketEvidence>, metadata: InstructionBytes): Hash {
  // LE bytes ff 01 00 00 include the two reserved bytes.
  require(metadata.readU32(0n) === 511n, "invalid binary header");
  require(u64(metadata.readU32(4n)) + 32n === metadata.length, "invalid binary payload length");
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
  return keccak256(inner);
}

function consume(record: Mut<ClaimRecord>, leaf: Hash, siblings: Vec<Hash>): void {
  require(merkleVerify(leaf, siblings, record.root), "invalid proof");
  record.claimed = true;
}

export function claim(a: ProofAccounts, network: Hash, market: Hash, checkpoint: Hash, metadata: string, siblings: Vec<Hash>): void {
  checkRecord(a.record, a.evidence, 0n, byteLength(metadata), siblings.length, 112n);
  checkTags(a.record, network, market, checkpoint);
  const leaf = textLeaf(a.record, metadata);
  consume(a.record, leaf, siblings);
}

export function claimCompact(a: ProofAccounts, marketId: u64, checkpointSequence: u64, policyVersion: u32, metadata: string, siblings: Vec<Hash>): void {
  checkRecord(a.record, a.evidence, 0n, byteLength(metadata), siblings.length, 36n);
  checkSelectors(a.evidence, marketId, checkpointSequence, policyVersion);
  const leaf = textLeaf(a.record, metadata);
  consume(a.record, leaf, siblings);
}

export function claimBinary(a: ProofAccounts, network: Hash, market: Hash, checkpoint: Hash, metadata: Vec<u8>, siblings: Vec<Hash>): void {
  checkRecord(a.record, a.evidence, 1n, metadata.length, siblings.length, 112n);
  checkTags(a.record, network, market, checkpoint);
  const data = instructionData();
  const leaf = binaryLeaf(a.record, a.evidence, data.slice(108n, 108n + metadata.length));
  consume(a.record, leaf, siblings);
}

export function claimCompactBinary(a: ProofAccounts, marketId: u64, checkpointSequence: u64, policyVersion: u32, metadata: Vec<u8>, siblings: Vec<Hash>): void {
  checkRecord(a.record, a.evidence, 1n, metadata.length, siblings.length, 36n);
  checkSelectors(a.evidence, marketId, checkpointSequence, policyVersion);
  const data = instructionData();
  const leaf = binaryLeaf(a.record, a.evidence, data.slice(32n, 32n + metadata.length));
  consume(a.record, leaf, siblings);
}
