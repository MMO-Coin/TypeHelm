// Test deployment with the same direct instructions and replay record as proof-f2.ts.
// Complete uploads and incremental verification use separate PDAs and share the claim record.
import {
  type Account,
  type AccountInfo,
  type FixedVec,
  type Hash,
  type HasOne,
  type Init,
  type InstructionBytes,
  type Mut,
  type Pubkey,
  type Seeds,
  type Signer,
  type SystemProgram,
  type Vec,
  type u8,
  u32,
  close,
  fixedVec,
  currentSlot,
  instructionData,
  keccak256,
  merkleVerify,
  minimumBalance,
  programId,
  require,
  sha256,
  u64,
} from "typesol";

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

export interface ProofBuffer {
  authority: Pubkey;
  funder: Pubkey;
  binding: Hash;
  digest: Hash;
  nonce: u64;
  expiresAtSlot: u64;
  total: u32;
  bytes: FixedVec<u8, 6248>;
}

function active(record: Account<ClaimRecord>, evidence: Account<MarketEvidence>): void {
  require(!record.claimed, "already claimed");
  require(evidence.status === 1n && evidence.root === record.root, "invalid evidence");
  const slot = currentSlot();
  require(evidence.validFromSlot <= slot && slot < evidence.validUntilSlot, "inactive evidence");
  require(record.treeVersion === 1n && record.depth > 0n && record.depth <= 64n, "invalid tree");
  require(evidence.profile <= 1n, "invalid profile");
}

function binding(record: Account<ClaimRecord>, evidence: Account<MarketEvidence>): Hash {
  return sha256(
    "proof-buffer-v1",
    record.key,
    evidence.key,
    record.root,
    record.network,
    record.market,
    record.checkpoint,
    record.treeVersion,
    record.depth,
    evidence.marketId,
    evidence.checkpointSequence,
    evidence.policyVersion,
    evidence.treeId,
    evidence.profile,
    evidence.validFromSlot,
    evidence.validUntilSlot,
  );
}

function leaf(record: Account<ClaimRecord>, evidence: Account<MarketEvidence>, metadata: InstructionBytes): Hash {
  if (evidence.profile === 0n) {
    require(metadata.isUtf8(), "invalid text");
    return keccak256(keccak256("F1-test", record.treeVersion, record.authority, record.network, record.market, record.checkpoint, metadata));
  }
  require(metadata.readU32(0n) === 511n && u64(metadata.readU32(4n)) + 32n === metadata.length, "invalid binary metadata");
  const digest = keccak256("TypeHelm-test:metadata:v1", metadata);
  return keccak256(
    keccak256(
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
    ),
  );
}

function verify(record: Mut<ClaimRecord>, evidence: Account<MarketEvidence>, data: InstructionBytes, compact: boolean): void {
  active(record, evidence);
  let header = 96n;
  if (compact) {
    header = 20n;
    require(data.readU64(0n) === evidence.marketId &&
      data.readU64(8n) === evidence.checkpointSequence &&
      data.readU32(16n) === evidence.policyVersion, "wrong selectors");
  } else {
    require(data.readHash(0n) === record.network && data.readHash(32n) === record.market && data.readHash(64n) === record.checkpoint, "wrong context");
  }
  const length = u64(data.readU32(header));
  require(length >= 32n && length <= 4096n, "invalid metadata length");
  const end = header + 4n + length;
  const depth = u64(data.readU32(end));
  require(depth === u64(record.depth) && data.length === end + 4n + 32n * depth, "invalid framing");
  const node = leaf(record, evidence, data.slice(header + 4n, end));
  const path = data.slice(end + 4n);
  require(merkleVerify(node, path, record.root), "invalid proof");
  record.claimed = true;
}

export function openProof(
  authority: Signer,
  record: HasOne<Seeds<Account<ClaimRecord>, ["f1", "@authority"]>, "authority">,
  evidence: Seeds<Account<MarketEvidence>, ["market-evidence", "@record"]>,
  funder: Mut<Signer>,
  buffer: Init<ProofBuffer>,
  systemProgram: SystemProgram,
  digest: Hash,
  nonce: u64,
  total: u32,
  expiresAtSlot: u64,
  maxRentLamports: u64,
  expectedBinding: Hash,
): void {
  const data = instructionData();
  require(data.length === 100n, "invalid open");
  active(record, evidence);
  require(binding(record, evidence) === expectedBinding, "wrong evidence");
  require(currentSlot() < expiresAtSlot && expiresAtSlot <= evidence.validUntilSlot, "invalid expiry");
  const base = 104n + 32n * u64(record.depth);
  require(u64(total) >= base + 32n && u64(total) <= base + 4096n, "invalid proof size");
  buffer.create(funder, ["proof", authority.key, digest, nonce]);
  require(minimumBalance(buffer) <= maxRentLamports, "rent cap exceeded");
  buffer.authority = authority.key;
  buffer.funder = funder.key;
  buffer.digest = digest;
  buffer.binding = expectedBinding;
  buffer.nonce = nonce;
  buffer.total = total;
  buffer.expiresAtSlot = expiresAtSlot;
}

export function writeProof(
  authority: Signer,
  buffer: HasOne<Seeds<Mut<ProofBuffer>, ["proof", "@buffer.authority", "@buffer.digest", "@buffer.nonce"]>, "authority">,
  offset: u32,
  chunk: Vec<u8>,
): void {
  const data = instructionData();
  require(currentSlot() < buffer.expiresAtSlot, "expired buffer");
  require(data.length === 16n + chunk.length && chunk.length > 0n, "invalid chunk");
  require(u64(offset) === buffer.bytes.length && u64(offset) + chunk.length <= u64(buffer.total), "invalid offset");
  buffer.bytes.pushAll(chunk);
}

function consumeUpload(record: Mut<ClaimRecord>, evidence: Account<MarketEvidence>, data: Vec<u8>, expected: Hash): void {
  require(sha256(data) === expected, "wrong digest");
  verify(record, evidence, data.slice(0n), false);
}

export function finishProof(
  a: ProofAccounts,
  buffer: Seeds<Mut<ProofBuffer>, ["proof", "@buffer.authority", "@buffer.digest", "@buffer.nonce"]>,
  funder: Mut<AccountInfo>,
): void {
  const data = instructionData();
  require(data.length === 8n, "invalid finish");
  require(a.authority.key === buffer.authority && funder.key === buffer.funder, "wrong participant");
  require(currentSlot() < buffer.expiresAtSlot, "expired buffer");
  require(binding(a.record, a.evidence) === buffer.binding, "changed evidence");
  require(buffer.bytes.length === u64(buffer.total), "incomplete proof");
  consumeUpload(a.record, a.evidence, buffer.bytes, buffer.digest);
  close(buffer, funder);
}

export function cancelProof(
  caller: Signer,
  buffer: Seeds<Mut<ProofBuffer>, ["proof", "@buffer.authority", "@buffer.digest", "@buffer.nonce"]>,
  funder: Mut<AccountInfo>,
): void {
  const data = instructionData();
  require(data.length === 8n && funder.key === buffer.funder, "wrong refund");
  require(caller.key === buffer.authority || currentSlot() >= buffer.expiresAtSlot, "unauthorized cancellation");
  close(buffer, funder);
}

export function claim(a: ProofAccounts, network: Hash, market: Hash, checkpoint: Hash, metadata: string, siblings: Vec<Hash>): void {
  require(a.evidence.profile === 0n, "wrong profile");
  const data = instructionData();
  verify(a.record, a.evidence, data.slice(8n), false);
}

export function claimCompact(a: ProofAccounts, marketId: u64, checkpointSequence: u64, policyVersion: u32, metadata: string, siblings: Vec<Hash>): void {
  require(a.evidence.profile === 0n, "wrong profile");
  const data = instructionData();
  verify(a.record, a.evidence, data.slice(8n), true);
}

export function claimBinary(a: ProofAccounts, network: Hash, market: Hash, checkpoint: Hash, metadata: Vec<u8>, siblings: Vec<Hash>): void {
  require(a.evidence.profile === 1n, "wrong profile");
  const data = instructionData();
  verify(a.record, a.evidence, data.slice(8n), false);
}

export function claimCompactBinary(a: ProofAccounts, marketId: u64, checkpointSequence: u64, policyVersion: u32, metadata: Vec<u8>, siblings: Vec<Hash>): void {
  require(a.evidence.profile === 1n, "wrong profile");
  const data = instructionData();
  verify(a.record, a.evidence, data.slice(8n), true);
}

// Incremental verification stores only the metadata and a commitment to the unprocessed path.
/** @layout borsh */
export interface ProofProgress {
  authority: Pubkey;
  funder: Pubkey;
  binding: Hash;
  session: Hash;
  remaining: Hash;
  node: Hash;
  nonce: u64;
  expiresAtSlot: u64;
  cursor: u32;
  depth: u32;
  metadataLength: u32;
  ready: boolean;
  metadata: Vec<u8>;
}

export interface VerificationAccounts {
  authority: Signer;
  record: HasOne<Seeds<Account<ClaimRecord>, ["f1", "@authority"]>, "authority">;
  evidence: Seeds<Account<MarketEvidence>, ["market-evidence", "@record"]>;
  progress: HasOne<Seeds<Mut<ProofProgress>, ["verify", "@progress.authority", "@progress.session", "@progress.nonce"]>, "authority">;
}

export function beginVerification(
  authority: Signer,
  record: HasOne<Seeds<Account<ClaimRecord>, ["f1", "@authority"]>, "authority">,
  evidence: Seeds<Account<MarketEvidence>, ["market-evidence", "@record"]>,
  funder: Mut<Signer>,
  progress: Init<ProofProgress>,
  systemProgram: SystemProgram,
  expectedBinding: Hash,
  metadataDigest: Hash,
  path: Hash,
  nonce: u64,
  expiresAtSlot: u64,
  maxRentLamports: u64,
  metadataLength: u32,
): void {
  const data = instructionData();
  require(data.length === 132n, "invalid begin");
  active(record, evidence);
  require(binding(record, evidence) === expectedBinding, "wrong evidence");
  require(currentSlot() < expiresAtSlot && expiresAtSlot <= evidence.validUntilSlot, "invalid expiry");
  require(metadataLength >= 32n && metadataLength <= 4096n, "invalid metadata length");
  const session = sha256("proof-session-v1", expectedBinding, metadataDigest, path);
  progress.create(funder, ["verify", authority.key, session, nonce], 233n + u64(metadataLength));
  require(minimumBalance(progress) <= maxRentLamports, "rent cap exceeded");
  progress.authority = authority.key;
  progress.funder = funder.key;
  progress.binding = expectedBinding;
  progress.session = session;
  progress.remaining = path;
  progress.node = metadataDigest;
  progress.nonce = nonce;
  progress.expiresAtSlot = expiresAtSlot;
  progress.depth = u32(record.depth);
  progress.metadataLength = metadataLength;
}

function liveProgress(record: Account<ClaimRecord>, evidence: Account<MarketEvidence>, progress: Account<ProofProgress>): void {
  active(record, evidence);
  require(currentSlot() < progress.expiresAtSlot, "expired verification");
  require(binding(record, evidence) === progress.binding && progress.depth === u32(record.depth), "changed evidence");
}

function verifiedLeaf(record: Account<ClaimRecord>, evidence: Account<MarketEvidence>, metadata: Vec<u8>, expected: Hash): Hash {
  require(sha256(metadata) === expected, "wrong metadata");
  return leaf(record, evidence, metadata.slice(0n));
}

export function writeVerificationMetadata(a: VerificationAccounts, offset: u32, chunk: Vec<u8>): void {
  liveProgress(a.record, a.evidence, a.progress);
  const data = instructionData();
  require(data.length === 16n + chunk.length && chunk.length > 0n && chunk.length <= 512n, "invalid metadata chunk");
  require(!a.progress.ready &&
    u64(offset) === a.progress.metadata.length &&
    u64(offset) + chunk.length <= u64(a.progress.metadataLength), "invalid metadata offset");
  for (const byte of chunk) a.progress.metadata.push(byte);
  if (a.progress.metadata.length === u64(a.progress.metadataLength)) {
    /** @heap */
    const bytes: FixedVec<u8, 4096> = fixedVec([]);
    bytes.pushAll(a.progress.metadata);
    const node = verifiedLeaf(a.record, a.evidence, bytes, a.progress.node);
    a.progress.node = node;
    a.progress.ready = true;
    a.progress.metadata.clear();
  }
}

export function advanceVerification(a: VerificationAccounts, offset: u32, next: Hash, siblings: Vec<Hash>): void {
  liveProgress(a.record, a.evidence, a.progress);
  const data = instructionData();
  require(data.length === 48n + 32n * siblings.length && siblings.length > 0n && siblings.length <= 16n, "invalid path chunk");
  require(a.progress.ready && offset === a.progress.cursor && u64(offset) + siblings.length <= u64(a.progress.depth), "invalid cursor");
  require(sha256("proof-chunk-v1", offset, next, data.slice(48n)) === a.progress.remaining, "unexpected siblings");
  for (const sibling of siblings) {
    const node = a.progress.node;
    if (node.compare(sibling) > 0n) a.progress.node = keccak256(sibling, node);
    else a.progress.node = keccak256(node, sibling);
  }
  a.progress.cursor = u32(u64(offset) + siblings.length);
  a.progress.remaining = next;
  if (a.progress.cursor === a.progress.depth) {
    require(next === sha256("proof-end-v1") && a.progress.node === a.record.root, "invalid proof");
  }
}

export function finishVerification(
  a: ProofAccounts,
  progress: Seeds<Mut<ProofProgress>, ["verify", "@progress.authority", "@progress.session", "@progress.nonce"]>,
  funder: Mut<AccountInfo>,
): void {
  const data = instructionData();
  require(data.length === 8n && a.authority.key === progress.authority && funder.key === progress.funder, "wrong verification participants");
  liveProgress(a.record, a.evidence, progress);
  require(progress.ready &&
    progress.cursor === progress.depth &&
    progress.remaining === sha256("proof-end-v1") &&
    progress.node === a.record.root, "incomplete verification");
  a.record.claimed = true;
  close(progress, funder);
}

export function cancelVerification(
  caller: Signer,
  progress: Seeds<Mut<ProofProgress>, ["verify", "@progress.authority", "@progress.session", "@progress.nonce"]>,
  funder: Mut<AccountInfo>,
): void {
  const data = instructionData();
  require(data.length === 8n && funder.key === progress.funder, "wrong refund");
  require(caller.key === progress.authority || currentSlot() >= progress.expiresAtSlot, "unauthorized cancellation");
  close(progress, funder);
}

// Version 1 fixes the lower subtree at nine levels and the market path at fourteen.
// Per-beneficiary addresses stay out of this commitment so a second claim can reuse it.
export interface SharedCheckpoint {
  scope: Hash;
  subtree: Hash;
  funder: Pubkey;
  createdAtSlot: u64;
  validUntilSlot: u64;
}

function checkpointScope(record: Account<ClaimRecord>, evidence: Account<MarketEvidence>): Hash {
  active(record, evidence);
  require(record.depth === 23n, "unsupported checkpoint depth");
  return sha256(
    "proof-checkpoint-9-v1",
    programId(),
    record.root,
    record.network,
    record.market,
    record.checkpoint,
    record.treeVersion,
    record.depth,
    evidence.marketId,
    evidence.checkpointSequence,
    evidence.policyVersion,
    evidence.treeId,
    evidence.profile,
    evidence.validFromSlot,
    evidence.validUntilSlot,
  );
}

export function publishCheckpoint(
  authority: Signer,
  record: HasOne<Seeds<Account<ClaimRecord>, ["f1", "@authority"]>, "authority">,
  evidence: Seeds<Account<MarketEvidence>, ["market-evidence", "@record"]>,
  funder: Mut<Signer>,
  cache: Init<SharedCheckpoint>,
  systemProgram: SystemProgram,
  scope: Hash,
  subtree: Hash,
  maxRentLamports: u64,
  siblings: Vec<Hash>,
): void {
  const data = instructionData();
  require(siblings.length === 14n && data.length === 532n, "invalid market path");
  require(scope === checkpointScope(record, evidence), "wrong checkpoint scope");
  require(merkleVerify(subtree, siblings, record.root), "invalid subtree");
  cache.create(funder, ["checkpoint", scope, subtree]);
  require(minimumBalance(cache) <= maxRentLamports, "checkpoint rent cap exceeded");
  cache.scope = scope;
  cache.subtree = subtree;
  cache.funder = funder.key;
  cache.createdAtSlot = currentSlot();
  cache.validUntilSlot = evidence.validUntilSlot;
}

export function claimWithCheckpoint(
  a: ProofAccounts,
  cache: Seeds<Account<SharedCheckpoint>, ["checkpoint", "@cache.scope", "@cache.subtree"]>,
  metadata: Vec<u8>,
  siblings: Vec<Hash>,
): void {
  const data = instructionData();
  require(!cache.isWritable && cache.dataLen === 120n, "invalid checkpoint account");
  require(cache.scope === checkpointScope(a.record, a.evidence), "wrong checkpoint scope");
  require(cache.createdAtSlot >= a.evidence.validFromSlot &&
    cache.createdAtSlot <= currentSlot() &&
    cache.validUntilSlot === a.evidence.validUntilSlot, "invalid checkpoint window");
  require(metadata.length >= 32n && metadata.length <= 4096n && siblings.length === 9n && data.length === 304n + metadata.length, "invalid observation path");
  const node = leaf(a.record, a.evidence, data.slice(12n, 12n + metadata.length));
  require(merkleVerify(node, siblings, cache.subtree), "invalid observation");
  a.record.claimed = true;
}

export function closeCheckpoint(
  caller: Signer,
  cache: Seeds<Mut<SharedCheckpoint>, ["checkpoint", "@cache.scope", "@cache.subtree"]>,
  funder: Mut<AccountInfo>,
): void {
  const data = instructionData();
  require(data.length === 8n && currentSlot() >= cache.validUntilSlot, "checkpoint still active");
  require(cache.funder === funder.key, "wrong checkpoint refund");
  close(cache, funder);
}
