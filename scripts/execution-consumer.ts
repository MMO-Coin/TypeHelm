/** Run in a new project against the packed SDK. No wallet, HTTP requests or private imports. */
import { getAddressDecoder, getBase64Decoder } from "@solana/kit";
import { computeProofRoot, hashF1Leaf } from "@typehelm/cli/proofs";
import { getTransactionLimits, type TransactionCapabilities } from "@typehelm/cli/transactions";
import * as sdk from "@typehelm/cli/execution";

const bytes = (value: number) => new Uint8Array(32).fill(value);
const key = (value: number) => getAddressDecoder().decode(bytes(value));
const authority = key(1),
  programAddress = key(2),
  genesisHash = key(3);
const binding = await sdk.bindBusinessOperation({
  genesisHash,
  programAddress,
  scope: key(4),
  subject: key(5),
  action: "refund",
  nonce: 1n,
  beneficiary: key(6),
});
sdk.assertSameOperation(await sdk.bindBusinessOperation(binding), binding);
for (const fn of [sdk.createLandingCoordinator, sdk.resumeLandingExecution, sdk.createEconomicVerifier, sdk.createEconomicEvidence, sdk.reviewLookupRoute]) {
  if (typeof fn !== "function") throw Error("Missing settlement or landing helper");
}
const proof = { network: bytes(4), market: bytes(5), checkpoint: bytes(6), metadata: bytes(109), siblings: [bytes(7)] };
const root = computeProofRoot(hashF1Leaf(authority, proof), proof.siblings);
// Simulate the two read-only responses used to recover an unsent F1 operation.
const discriminator = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("account:ClaimRecord"));
const record = new Uint8Array([...new Uint8Array(discriminator, 0, 8), ...bytes(1), ...proof.network, ...proof.market, ...proof.checkpoint, ...root, 1, 1, 0]);
const rpc = {
  getGenesisHash: () => ({ send: async () => genesisHash }),
  getMultipleAccounts: () => ({
    send: async () => ({ context: { slot: 100n }, value: [{ owner: programAddress, executable: false, data: [getBase64Decoder().decode(record), "base64"] }] }),
  }),
} as unknown as sdk.ProofCoordinatorOptions["rpc"];
const policy: sdk.ExecutionPolicy = {
  version: 1,
  maxPriorityFeeLamports: 0n,
  maxTotalFeeLamports: 10000n,
  maxTipLamports: 0n,
  maxRentLamports: 0n,
  maxTransactions: 1,
  maxAttempts: 1,
};
for (const version of [0, 1] as const) {
  const storage = sdk.createMemoryStorage();
  const journal = sdk.createExecutionJournal(storage);
  const capabilities: TransactionCapabilities = {
    version,
    genesisHash,
    limits: getTransactionLimits(version),
    sdk: "supported",
    cluster: "supported",
    wallets: [],
    rpc: { simulate: "supported", submit: "supported", confirm: "supported", read: "supported" },
  };
  const options: sdk.ProofCoordinatorOptions = {
    operationId: "consumer-" + version,
    policy,
    journal,
    rpc,
    request: {
      version,
      format: "F1",
      feePayer: authority,
      localSigners: [authority],
      expectedGenesisHash: genesisHash,
      claim: { programAddress, authority, verifier: "f1", proof, root, claimed: false },
      ...(version === 0 ? { v0: { capabilities, baseFeeLamports: 5000n } } : { v1: { capabilities, baseFeeLamports: 5000n } }),
    },
    submission: { delivery: { kind: "rpc" }, rpcEvidence: { rpc, version, genesisHash, operations: { submit: true, confirm: true, read: true } } },
  };
  const coordinator: sdk.ExecutionCoordinator = await sdk.createExecutionCoordinator(options);
  const id: sdk.ExecutionId = coordinator.executionId;
  if (coordinator.version !== version || coordinator.format !== "F1" || coordinator.transactionCount !== 1) throw Error("Unexpected route");
  const next = sdk.createExecutionJournal(storage);
  const restored = await sdk.resumeProofExecution({ ...options, journal: next }, id);
  if (restored.status !== "ready" || restored.executionId !== id || restored.entry.state.attempt !== 1) throw Error("Restart mismatch");
  if ((await restored.cancelProofExecution()) !== "cancelled") throw Error("Cancellation failed");
  for (const format of ["jsonl", "csv"] as const) {
    const evidence = sdk.importExecutionEvidence(sdk.exportExecutionEvidence(await next.list(), format), format);
    const [hint] = evidence.hints;
    if (evidence.verified || hint.executionId !== id || hint.version !== version || hint.signature !== null || hint.reportedStatus !== "cancelled")
      throw Error("Bad evidence");
  }
  if ((await journal.recover(id))?.action !== "stopped") throw Error("Stale journal");
  journal.close();
  next.close();
}
for (const name of ["liveApproval", "historyReader", "createApprovalPlan", "createOwnership", "planProofOperation", "signProof"]) {
  if (Object.hasOwn(sdk, name)) throw Error("Unexpected public helper " + name);
}
console.log("Execution consumer passed for v0/v1 planning, restart, cancellation and evidence");
