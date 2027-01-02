# Recover an execution

Save the execution ID before collecting signatures. Retain the original operation ID, claim, program, expected genesis, policy, authority generation, delivery channel and session inputs. On restart, reconnect to the same [journal](execution-storage.md) and rebuild the options from trusted application data.

## Resume an operation

```ts
import {
  resumeProofExecution,
  type ExecutionId,
  type ProofCoordinatorOptions,
} from "@typehelm/cli/execution";

export async function restore(options: ProofCoordinatorOptions, id: ExecutionId) {
  const coordinator = await resumeProofExecution(options, id);
  if (coordinator.status === "pending") await coordinator.reconcileExecution();
  return coordinator;
}
```

Resuming makes read-only network observations and can update the journal. It never signs a transaction. Check the returned status before asking for another approval.

| Status | Application action |
| --- | --- |
| ready | Show the newly prepared step. An old wallet review is invalid after restart. |
| pending | Look up the original signature again. A missing RPC response leaves the outcome unknown. |
| disputed | Stop delivery. Resolve inconsistent provider observations before reconciling again. |
| completed | Show the verified result and fee totals. Do not open a second claim. |
| cancelled | Check the original funder's refund if a session had opened. |
| failed | Inspect the failure and check for outstanding rent before deciding how to proceed. |

If the operation ID, policy or packet boundaries have changed, recover with the original inputs first. A different submission channel changes the plan binding. The coordinator checks earlier receipts, the current claim flag and the session cursor. It stops on missing or substituted evidence.

## Delivery boundaries

Before submission, the coordinator can discard an unsent preparation and require fresh approval. Once a send could have reached an endpoint, the journal can only guide reconciliation. Expiry prevents a new landing with an old blockhash. It cannot rule out an earlier landing.

For a lower-level transaction, use `deriveExecutionId`, `journal.begin` and the journal handle's `append` method to record planning, preparation and approval. Bind the exact reviewed bytes with `executionMessageDigest`. Pass the live signed handle to `submitExecutionWithRetry`. The retry limit includes the first attempt. Retries use identical bytes on the selected transport. Protected delivery needs an explicit adapter with its own preflight. After restart use `reconcileExecution` with the original signature and pinned history providers. A recovered handle cannot resume sending.

## Session cleanup

For a batched finish, check the session balance and the original funder's credit. The SDK accounts for the network fee and signed tip transfers. If another transfer changes the funder's balance and the credit cannot be verified, keep the rent outstanding and review the original receipt. Do not submit another claim.

Before opening, `cancelProofExecution()` cancels locally. After opening, supply an approval callback for a separate cancellation transaction. Resolve any outstanding submission first. `recoverProofSession` can inspect a stalled temporary or incremental account and prepare cleanup even after evidence expiry. It cannot infer success from disappearance. Check the original funder and reconcile the refund against balances.

Use `createCheckpointLifecycle` to refresh a cache, plan a claim or publication, reconcile a publication race and prepare cleanup after expiry. A publication needs a separate spending decision. Compare reuse costs with `compareCheckpointCosts`.

## Historical reconstruction

Use `readProofTransaction` from the proof SDK for a single transaction. Use `reconstructProofSession` for a complete ordered session. Keep instruction-time archives and the original cluster and program scope. Preserve transaction and instruction positions when multiple writes share a slot. A finish alone cannot recreate a witness. Distinguish decoded bytes from verified evidence. Keep unresolved, disputed and invalid results out of settlement. The [historical verification guide](historical-verification.md) describes the evidence checks.
