# Execute a v0 route with existing address lookup tables

Use `bindLookupRoute` before handing a v0 request to the coordinator. Start with ordinary accounts and an ordered list of table addresses approved by the application. Verify the cluster and route quote independently.

```ts
import {
  bindLookupRoute,
  createTransactionCoordinator,
  reviewLookupRoute,
} from "@typehelm/cli/execution";

const request = await bindLookupRoute(
  rpc,
  { version: 0, feePayer: payer.address, instructions },
  approvedTables,
  { expectedGenesisHash: options.operation.genesisHash },
);
const coordinator = await createTransactionCoordinator({ ...options, rpc, request });
const review = await coordinator.prepareExecution();
const route = reviewLookupRoute(review.transaction);
const signers = await approve(review, route);
await coordinator.submitExecution(review, signers);
```

The helper reads the approved accounts together. It checks ownership, state and active indexes. A table that covers only one eligible key cannot save space. The payer, signers and program addresses stay static. The SDK never creates, extends or pays rent for a table in this flow. If the transaction still exceeds the wire limit, preparation stops before signing. v1 rejects lookup tables.

## Review and signing

The final review lists each selected table, index, address and writable flag in [runtime order](https://solana.com/docs/core/transactions/versioned-transactions). All writable lookups precede all read-only lookups, even across tables. Compare the resolved accounts with the intended recipients, vaults and authorities. The review is undefined when the packet uses no lookups.

Use the exact size estimator with the same resource settings as the transaction. The prepared size includes signatures and table overhead. A fixed instruction layout can use the [fixed-layout policy](transaction-instruction-policy.md) if the bank can execute it within its existing budget.

Bound routes require a table reader on the preparation endpoint. The SDK checks active mappings after simulation, before and after signing, and before delivery. An unrelated append is safe. A changed index, stale response or inactive table stops the attempt. Legacy requests that supply a snapshot without a table reader retain offline snapshot behavior.

## Restart

Retain the original bound request in application storage, including its snapshot and bigint slot. Reopen the same operation with `resumeTransactionExecution`. The journal pins a digest of the route settings. Dropping the binding or changing the selected mapping cannot authorize a replacement attempt.

Recovery verifies the signed message and checks the historical loaded addresses against the original indexes and effective privileges. Missing lookup evidence leaves the operation pending. A conflicting address or privilege is disputed. Use an archival provider to fill a gap. Reading today's table cannot establish what landed.

## MMO qualification

The private runner executes a separate oversized D4 scenario in LiteSVM. The application supplies an unhelpful table and a useful one. The 1,434-byte route fits in 1,127 bytes using one table, including its 45-byte lookup descriptor. The runner checks two writable and nine read-only addresses, interrupts effect verification and resumes from SQLite. It requires one approval and one send. The original 22 scenarios per version keep their own counts.
