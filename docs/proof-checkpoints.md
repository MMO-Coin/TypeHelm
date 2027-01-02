# Reusing a proof checkpoint

A checkpoint saves work when several claims share a subtree. In the test verifier, the first nine siblings lead to that subtree and the next fourteen lead to a finalized market root. The cache holds the authenticated subtree for a bounded time. Each beneficiary still needs their own signer, claim record and evidence.

## Choose a lookup result

```ts
import {
  getCheckpointAddress, planHybridProofExecution,
  type CheckpointAccount, type ProofExecutionRequest
} from "@typehelm/cli/proofs";
import type { Address } from "@solana/kit";

export async function planWithCache(
  request: ProofExecutionRequest,
  readConfirmed: (address: Address) => Promise<CheckpointAccount | null>,
) {
  const address = await getCheckpointAddress(request.claim);
  const checkpoint = await readConfirmed(address);
  return planHybridProofExecution(request, { checkpoint });
}
```

Use a deployment with the checkpoint instructions and a depth-23 evidence record. Leave the format on auto. Read the derived address on the pinned cluster at or after the evidence slot. Return the actual account address, owner as `programAddress`, executable flag, raw bytes and read slot. Preserve lookup errors. A timeout gives no evidence of a miss.

| Observation | Action |
| --- | --- |
| Confirmed account | Check the owner, address, scope, subtree, and validity window. The claim reads the PDA without a write lock. |
| Confirmed absence | Pass `null`. The hybrid planner can still use a complete path. Nine lower siblings alone cannot prove the full root. |
| Stale, expired or mismatched account | Stop and refresh the evidence. A new lookup must independently authenticate the record. |

Use `planCheckpointClaim` if the application requires a cache hit. A cache hit still consumes the same replay flag as a direct claim.

## Publish and close

1. With a complete proof, request a rent quote for `CHECKPOINT_SPACE` (120 bytes). Call `planCheckpointPublication` with the verified program address, quoted rent and rent ceiling. Review and fund publication separately. It leaves the claim unconsumed.
2. Confirm publication and fetch the account. If another publisher wins, validate their account before reuse. The scope binds the deployed program, root, network, market, tree, selectors, profile and validity window. See the [exact encoding](proof-formats.md#publish-once).
3. At or after the exclusive end slot, fetch a fresh snapshot. Any signer can use `closeCheckpointInstruction` to request cleanup. Rent returns to the original funder.

The [measured layouts](proof-benchmarks.md) save 435 bytes per cached claim over F2. Publication and cleanup cost separate fees. For historical verification, archive the evidence and the checkpoint at the execution slot before the cache disappears.
