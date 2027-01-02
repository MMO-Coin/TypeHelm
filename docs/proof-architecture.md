# Proof SDK

Use `@typehelm/cli/proofs` to encode a proof, check it against a pinned market record and plan how to submit it. The SDK targets the TypeHelm test verifier ABI. Check the deployed program, account layouts and instruction set before using it with another application. The local tests use synthetic trees.

Install the optional hashing peer in the project that imports proofs.

```sh
npm install @typehelm/cli @noble/hashes@^2.4.0
```

The CLI and transaction entry point can run without the proof peer. Import the SDK through the package subpath. Files under `dist/proofs/` are implementation details.

## Check a payload offline

```ts
import {
  compactProof, decodeCompleteProof, encodeCompactProof, estimateProofSize,
  proofInstructions, type ProofContext
} from "@typehelm/cli/proofs";
import type { Address } from "@solana/kit";

export async function checkClaim(bytes: Uint8Array, authority: Address, context: ProofContext) {
  const proof = decodeCompleteProof(bytes);
  const compact = compactProof(proof, context);
  const claim = {
    programAddress: context.expected.programAddress, authority, context,
    verifier: "evidence", claimed: false, inputFormat: "F2", profile: "utf8", proof: compact
  } as const;
  await proofInstructions(claim);
  return { claim, body: encodeCompactProof(compact) };
}

console.log(estimateProofSize("F2", 32, 23)); // 796 payload bytes
```

Supply a context from an authenticated account read on the pinned cluster. Pin the expected program, evidence address, network, selectors, tree and root independently. The example assumes you checked that the claim record is unclaimed. The program checks that flag again at execution.

The codec checks lengths and encoding. Compact conversion checks that one finalized record can restore the omitted tags. `proofInstructions` derives the beneficiary record and evidence addresses, hashes the authority and leaf fields and checks the path against the expected root. Only successful execution consumes the claim.

## From evidence to receipt

| Stage | Public API | Review |
| --- | --- | --- |
| Decode | `decodeCompleteProof`, `decodeCompactProof`, `decodeBinaryMetadata` | Select the format and metadata profile from the deployment. |
| Authenticate | `resolveProofContext`, `reconstructCompleteProof`, `proofInstructions` | Check record ownership, selectors, validity and membership. |
| Plan | `planProofExecution`, `planHybridProofExecution`, `planSponsoredProofExecution` | Inspect all rejections, the route, required signatures, fees and refundable rent. |
| Prepare and sign | `prepareTransaction` or the sponsor's `prepareNext`, then `signPreparedTransaction` | Review the simulated message and its lifetime before approval. |
| Submit | `submitAndConfirmTransaction` | Keep the signature. Resolve an uncertain outcome before retrying or resuming. |
| Read | `readProofTransaction` | Distinguish transaction status, claim attempts and reconstruction evidence. |

The [client example](client.md#prepare-a-proof-claim) connects a plan to the transaction SDK. [Planning](proof-planning.md) covers route selection, [checkpoints](proof-checkpoints.md) covers reuse and [formats](proof-formats.md) specifies the bytes and account lifecycles. Use the [benchmarks](proof-benchmarks.md) to compare measured costs.

## Qualification

From a source checkout with the test toolchain installed, run the following after `pnpm build`.

```sh
pnpm exec vitest run test/client/proof- test/integrations/proof- test/client/transaction- test/cli/release-check.test.ts
pnpm bench:proofs
pnpm smoke:proofs
pnpm smoke:transactions
```

The two smoke commands each start a disposable loopback validator. Use a validator with active v1 for the full run. On a v0-only validator, pass `--allow-v0-only` to each command. The proof run checks exact packet limits, signatures, state changes, history, replay, refunds and competing claims. The transaction run waits for actual blockhash expiry.

For a [fresh package check](transaction-architecture.md#installed-package), pack the CLI and pass the archive to `pnpm test:package`. It installs the transaction consumer first, adds the optional hashing peer, then compiles and runs a proof consumer outside the source tree. Public clusters, production market data and external wallets require separate qualification.
