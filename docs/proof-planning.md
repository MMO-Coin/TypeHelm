# Choosing a proof route

Start with one `ProofExecutionRequest`. Pin the cluster genesis hash, verifier, authority, payer and the signer set. Supply a capability report for each transport you want to try. Check simulation, submission and confirmation support on the same endpoint. The planner works offline.

## Execute the selected route

Use the [execution coordinator](execution-architecture.md#coordinate-a-proof) when an operation must survive a restart. Give it the original request and the same route constraints you reviewed. It plans again and pins the chosen route, delivery channel and packet boundaries. Use the returned step count to explain how many approvals the operation may need. A fixed-size estimate cannot authorize a send. Preserve the journal when a response is missing.

## Which planner to call

| Requirement | Planner | Result |
| --- | --- | --- |
| One atomic claim | `planProofExecution(request)` | First eligible direct packet, checking v0 before v1 and F1 before F2 within a version |
| Allow a full upload on overflow | `planProofExecution(request, upload)` | Direct selection first, then a temporary proof account |
| Bound each verification step | `planIncrementalProofExecution(request, options)` | A resumable plan with ordered chunks |
| Use a known checkpoint | `planCheckpointClaim(request, account)` | A claim against a validated read-only account |
| Compare eligible routes | `planHybridProofExecution(request, policy)` | One selected route and a summary of each candidate checked |
| Enforce sponsor limits | `planSponsoredProofExecution(request, policy)` | Hybrid selection and a sponsor-controlled preparation function |

A version pin applies to every candidate. A format pin in the hybrid planner limits the choice to a direct packet. Leave both on `"auto"` to compare alternatives. Generated clients still default to v0. Supplying only v0 evidence cannot enable v1.

## Review the selection

```ts
import { planHybridProofExecution, type ProofExecutionRequest, type HybridProofOptions } from "@typehelm/cli/proofs";

export async function review(request: ProofExecutionRequest, policy: HybridProofOptions) {
  const result = await planHybridProofExecution(request, policy);
  if (result.status === "blocked") return result.candidates;
  const selected = result.selected;
  console.log(selected.route, selected.version, selected.totalWireBytes, selected.totalFeeLamports);
  switch (selected.route) {
    case "direct":
    case "checkpoint":
      return selected.plan;
    case "temporary":
    case "incremental":
      return selected.plan.open;
  }
}
```

Keep the entire selected plan if you intend to resume a session. A blocked result has no executable request. Malformed proofs and mismatched evidence throw a `ProofError`. Fix the evidence before trying again.

Hybrid planning compares direct claims and supplied [checkpoints](proof-checkpoints.md) first. Only a packet overflow or a sibling bound can justify a session, and each session route needs explicit options. Among eligible routes it prefers fewer transactions. If all tied fees are known it compares them next, followed by less rent, v0 and fewer siblings per instruction. F1 wins any remaining direct tie.

## Budget and resume

* The payload estimate excludes the instruction discriminator, accounts, resource settings and signatures. Use the selected packet sizes. In `prepare` mode review the final simulation and fee quote. In `fixed` mode preparation options are null.
* Supply `baseFeeLamports` for the exact signer set when enforcing a total fee cap. An unknown fee stays null. Allow for staging fees, rent and separate cleanup or retry costs.
* A temporary account stores a complete proof. Incremental verification stores a cursor and running node and accepts at most 16 siblings per advance. Confirm the open transaction, fetch fresh state and call `nextProofUploadStep` or `nextVerificationStep` after each confirmation. Only the finish transaction consumes the claim. An earlier successful write survives a failed finish.
* For [sponsorship](proof-formats.md#sponsored-claims), supply independent pins and fee caps, use `prepareNext` on the same RPC and collect both approvals. A session requires a fresh account snapshot for each subsequent step. Preserve the original funder for refunds.
* For [historical reads](proof-formats.md#historical-claim-decoding), keep the genesis hash, signature, instruction index, metadata profile and authenticated execution-slot snapshots. A current record cannot establish historical context. A finish transaction alone leaves the original proof unresolved.
