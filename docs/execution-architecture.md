# Transaction and proof execution

Use `@typehelm/cli/execution` to run a proof claim across wallet reviews, transaction confirmations and application restarts. Install `@noble/hashes@^2.4.0` alongside the CLI and Kit before importing this subpath. The coordinator combines the [proof planner](proof-planning.md) and [transaction SDK](transaction-architecture.md). Your application supplies trusted evidence, the journal, a qualified endpoint and the UI for each approval.

## Coordinate a proof

```ts
import {
  createExecutionCoordinator,
  type ApproveProofStep,
  type ExecutionId,
  type ProofCoordinatorOptions,
} from "@typehelm/cli/execution";

export async function runClaim(
  options: ProofCoordinatorOptions,
  remember: (id: ExecutionId) => Promise<void>,
  review: ApproveProofStep,
) {
  const operation = await createExecutionCoordinator(options);
  await remember(operation.executionId);
  const status = await operation.execute(review);
  return { id: operation.executionId, status, budget: operation.budget };
}
```

Set a stable, application-specific `operationId` and a [spending policy](execution-fees.md). Use a simulated request with base fee estimates. Pass the same RPC object in `options.rpc` and `submission.rpcEvidence.rpc`. Pin its version, genesis and submit, confirm and read capabilities. Choose RPC or protected delivery up front. Supply either self-funded routes or a sponsorship agreement.

The callback receives the step, index, exact prepared transaction and fee breakdown. Return only the approved signers. Throw to decline. For a UI that advances one step at a time, call `prepareNextExecutionStep()` and give that same review object to `submitExecutionStep(review, signers)`. A restart requires a new review of any unsent step.

Persist the ID with the original inputs. If a crash interrupts this handoff, reconcile the scoped entries from `journal.list()` before opening another operation. See [storage](execution-storage.md), [recovery](execution-recovery.md) and [measured outcomes](execution-benchmarks.md).

## What the user approves

Keep the economic operation distinct from the transaction that carries it. A claim can require several transactions. A submission timeout can leave the result of one signed transaction unknown. Neither circumstance permits another payout.

Before asking for a signature, the application must establish the expected cluster, verifier program, beneficiary, authority, fee payer, ordered instructions, account privileges and spending limits. For an evidence claim, authenticate the market record and pin the network, tree, selectors, root and validity window independently of the proof. Select the leaf profile from the deployment. The proof bytes alone cannot identify a trusted root.

The existing verifier derives the record from the authority and includes that authority in the leaf. Changing a wallet changes both bindings. Never reinterpret a historical proof for a replacement signer. The reference programs model historical evidence claims. Ordinary LP fee accounting stays with the market program.

## One approved transaction

| Boundary | Caller and SDK obligations | When to stop |
| --- | --- | --- |
| Plan | Pass the full instruction batch and signer set. Use the [proof planner](proof-planning.md) for claims. Inspect candidates, version, wire bytes, fee quotes and rent. | Unsupported or unknown required capabilities, a blocked selection, mismatched evidence or an exceeded limit |
| Prepare | Use the selected request and preparation options with the pinned RPC. Check the simulation slot, lifetime, loaded data, signer addresses and final fees. A fixed-size plan has no preparation options. | Expired evidence, stale reads, failed simulation or a missing quote under a total cap |
| Approve | Review the exact message. Collect all required signatures with `signPreparedTransaction`. For sponsorship, use the sponsor's `prepareNext` and its original endpoint. | Wrong signer, changed message, unavailable approval or expired blockhash |
| Submit | Pass the original prepared object, its signed transaction and endpoint evidence to `submitAndConfirmTransaction`. The generic runtime reserves that plan before sending once. | Rejection, cancellation or an uncertain reply. Keep the original signature for reconciliation. |
| Confirm | Check the result at the requested commitment. `confirmSubmittedTransaction` can continue observation on the same submitted plan without another send. | A failed transaction cannot advance a session. An inconclusive result needs further evidence. |
| Read back | Use `readTransaction` or `readProofTransaction` on the pinned cluster. Compare the record, signer roles, signature, program, instruction index and expected effects. | A missing record, conflicting data or absent execution status cannot establish success. |

Preparation and submission associate private verification data with objects in memory. A copied or deserialized plan does not restore those associations. Confirming a transaction and independently reconstructing its proof answer different questions.

## Claim routes and atomicity

| Route | Evidence and execution boundary |
| --- | --- |
| Direct F1 | The complete path and tags travel in the instruction. The original two-account verifier supports this route. |
| Direct F2 | The evidence verifier restores the omitted tags from the authenticated record. It checks the same beneficiary and root as F1. |
| Shared checkpoint | Publication authenticates the upper path and leaves the claim untouched. Each claim checks its lower path using the read-only cache and its own record. |
| Temporary upload | Confirm open and each ordered write. Use `nextProofUploadStep` with a fresh account snapshot. Finish verifies the complete proof and consumes the claim. |
| Incremental verification | Confirm open, metadata writes and each bounded advance. Use `nextVerificationStep` to check the cursor and commitment. Finish requires the final root and consumes the claim. |

Within the evidence deployment, all claim routes share one replay flag. Only a successful claim or finish consumes it. A failed finish rolls back its own transaction. Earlier confirmed writes remain until completion or cleanup. Never split an unrelated atomic batch to make a proof fit. Upload and incremental routes require explicit session settings. A cache miss does not authorize publication or rent spending.

A sponsor may pay fees and fund an approved account without gaining the beneficiary's rights. Keep base fees, priority fees, tips, rent and refunds distinct. Respect per-transaction and aggregate caps. Only the original funder receives the session or cache refund. Budget separately for cancellation and retries.

## Handling an interruption

The journal compares revisions before each update. A competing writer can lose that race. Refresh the winning record before deciding what to show the user.

| Observation | Required response |
| --- | --- |
| No send was attempted | Refresh stale evidence and obtain approval for any changed message. |
| A send may have reached the endpoint | Look up the original signature on the pinned cluster. Keep private delivery on its original channel. A timeout cannot authorize another operation. |
| The blockhash expired | Check history and the affected accounts. Expiry prevents a new landing with that blockhash, but a previous landing can still reach commitment. |
| A session account exists | Check address, owner, authority, funder, nonce, binding, expiry and progress against the approved plan. Reconcile earlier signatures before advancing. |
| A session account disappeared | Distinguish successful finish from cancellation, cleanup or an incomplete read. Check the claim record and refund history before considering a new session. |
| Sources disagree or history is incomplete | Preserve the unresolved evidence and stop automatic execution. Do not infer failure from a missing RPC result. |

The retry path preserves the original message, signatures, endpoint restrictions and spending limits. Rebuilding with a new blockhash requires fresh approval. Local history must exclude keys, credentials and raw signed transactions. Imported records can guide a lookup and cannot grant authority.

## Historical evidence

Only successful transactions contribute claims. Inspect attempts separately. An F1 payload can be decoded without proving membership. F2 and checkpoint reconstruction require authenticated instruction-time snapshots. Preserve ordering within a slot. A session finish alone lacks the original upload or advances and remains unresolved.

See [historical claim decoding](proof-formats.md#historical-claim-decoding), [checkpoint reuse](proof-checkpoints.md) and the [compatibility checks](execution-compatibility.md) for the precise boundaries.
