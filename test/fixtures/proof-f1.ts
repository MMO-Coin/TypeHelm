// Test-only F1 profile. The three 32-byte context tags and UTF-8 metadata are
// illustrative. They do not define the MMO Liquidity production ABI.
import {
  type Hash,
  type HasOne,
  type Mut,
  type Pubkey,
  type Seeds,
  type Signer,
  type Vec,
  type u8,
  byteLength,
  instructionData,
  keccak256,
  merkleVerify,
  require,
  u64,
} from "typesol";

// The harness preloads a trusted, program-owned claim record. No caller sets its root.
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

export function claim(
  authority: Signer,
  record: HasOne<Seeds<Mut<ClaimRecord>, ["f1", "@authority"]>, "authority">,
  network: Hash,
  market: Hash,
  checkpoint: Hash,
  metadata: string,
  siblings: Vec<Hash>,
): void {
  require(!record.claimed, "already claimed");
  require(network === record.network, "wrong network");
  require(market === record.market, "wrong market");
  require(checkpoint === record.checkpoint, "wrong checkpoint");
  require(record.treeVersion === 1n, "wrong tree version");
  require(siblings.length > 0n && siblings.length <= 64n && siblings.length === u64(record.depth), "wrong depth");
  const length = byteLength(metadata);
  require(length >= 32n && length <= 4096n, "invalid metadata length");
  const data = instructionData();
  require(data.length === 112n + length + 32n * siblings.length, "noncanonical proof");
  const leaf = keccak256(keccak256("F1-test", record.treeVersion, authority.key, network, market, checkpoint, metadata));
  require(merkleVerify(leaf, siblings, record.root), "invalid proof");
  record.claimed = true;
}
