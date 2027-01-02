/** Copied to a fresh npm project by test-package.ts. Use published entry points only. */
import { bytesEqual, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import {
  compactProof,
  computeProofRoot,
  decodeBinaryMetadata,
  decodeCompactProof,
  decodeCompleteProof,
  encodeBinaryMetadata,
  encodeCompactProof,
  encodeCompleteProof,
  estimateProofSize,
  hashF1Leaf,
  planHybridProofExecution,
  planSponsoredProofExecution,
  proofAccounts,
  readProofTransaction,
  reconstructCompleteProof,
  ProofError,
  type ProofContext,
  type ProofExecutionRequest,
} from "@typehelm/cli/proofs";
import { estimateTransactionSize, getTransactionLimits, type TransactionCapabilities } from "@typehelm/cli/transactions";

const bytes = (value: number) => new Uint8Array(32).fill(value);
const key = (value: number) => getAddressDecoder().decode(bytes(value));
const authority = key(1),
  programAddress = key(100),
  genesisHash = key(99);
const { record } = await proofAccounts(programAddress, authority);
const [address] = await getProgramDerivedAddress({ programAddress, seeds: ["market-evidence", getAddressEncoder().encode(record)] });
const proof = { network: bytes(2), market: bytes(3), checkpoint: bytes(4), metadata: bytes(109), siblings: Array.from({ length: 23 }, (_, i) => bytes(i)) };
const common = {
  marketId: 1n,
  checkpointSequence: 2n,
  policyVersion: 3,
  network: proof.network,
  treeId: bytes(5),
  root: computeProofRoot(hashF1Leaf(authority, proof), proof.siblings),
};
const context: ProofContext = {
  slot: 100n,
  expected: { ...common, programAddress, recordAddress: address },
  records: [
    {
      ...common,
      address,
      owner: programAddress,
      market: proof.market,
      checkpoint: proof.checkpoint,
      depth: 23,
      treeVersion: 1,
      domain: "market-evidence",
      status: "finalized",
      validFromSlot: 90n,
      validUntilSlot: 110n,
    },
  ],
};
const full = encodeCompleteProof(proof);
const compact = encodeCompactProof(compactProof(decodeCompleteProof(full), context));
const decoded = decodeCompactProof(compact);
if (
  full.length !== 872 ||
  compact.length !== 796 ||
  compact.length !== estimateProofSize("F2", 32, 23) ||
  !bytesEqual(encodeCompleteProof(reconstructCompleteProof(decoded, context)), full)
)
  throw Error("Proof round trip failed");
try {
  reconstructCompleteProof(decoded, { ...context, slot: 110n });
  throw Error("Expired context accepted");
} catch (error) {
  if (!(error instanceof ProofError) || error.code !== "CONTEXT_MISMATCH") throw error;
}
const binary = encodeBinaryMetadata({ version: 1, sourceId: 1n, observationSequence: 2n, observedSlot: 3n, payload: bytes(255) });
if (!bytesEqual(decodeBinaryMetadata(binary).payload, bytes(255))) throw Error("Binary metadata round trip failed");

for (const version of [0, 1] as const) {
  // Synthetic transport evidence for an offline consumer, never sent to an RPC.
  const capabilities: TransactionCapabilities = {
    version,
    genesisHash,
    limits: getTransactionLimits(version),
    sdk: "supported",
    cluster: "supported",
    wallets: [],
    rpc: { simulate: "supported", submit: "supported", confirm: "supported", read: "unknown" },
  };
  const input: ProofExecutionRequest = {
    version,
    format: "F2",
    expectedGenesisHash: genesisHash,
    feePayer: authority,
    localSigners: [authority],
    claim: { programAddress, authority, verifier: "evidence", claimed: false, profile: "utf8", proof: decoded, inputFormat: "F2", context },
    ...(version === 0 ? { v0: { capabilities } } : { v1: { capabilities } }),
  };
  const { selected } = await planHybridProofExecution(input);
  if (
    selected?.route !== "direct" ||
    selected.version !== version ||
    selected.format !== "F2" ||
    selected.totalWireBytes !== estimateTransactionSize(selected.plan.request).wireBytes
  )
    throw Error("Unexpected proof plan");
}
if (typeof planSponsoredProofExecution !== "function" || typeof readProofTransaction !== "function") throw Error("Missing proof helpers");
