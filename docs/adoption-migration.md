# Move an MMO operation to the public SDK

Keep the existing transaction version until the chosen RPC, wallet and signer set support a change. Omitting the version still selects v0. An isolated instruction must stand alone. Binding a policy also protects the reviewed instruction order and resource requirements through preparation.

## Check a refund before review

Build the operation from the original order, cluster and beneficiary. Compare it with the trusted binding before asking a wallet to sign. A matching ID alone cannot detect a changed recipient.

```ts
import type { Address, Instruction } from "@solana/kit";
import { assertIsolatedInstructions, withInstructionPolicy } from "@typehelm/cli/transactions";
import { assertSameOperation, bindBusinessOperation, type BusinessOperation, type BusinessOperationBinding } from "@typehelm/cli/execution";

export async function reviewRefund(
  order: BusinessOperation,
  previous: BusinessOperationBinding,
  feePayer: Address,
  instructions: readonly Instruction[],
) {
  const binding = await bindBusinessOperation(order);
  assertSameOperation(binding, previous);
  assertIsolatedInstructions(instructions);
  const request = withInstructionPolicy({ version: 0, feePayer, instructions }, { kind: "isolated" });
  return { binding, request };
}
```

For an address lookup table, review the resolved account route before approval. For a protected bundle, review all packets and the single tip together. The portable execution entry point exports the review and result types. Use the Node entry point to execute or recover the bundle.

## Open a reservation

Pause legacy writers and review the [migration inventory](mmo-adoption.md). Every worker needs the same holds file and a digest from the trusted review. Include every related obligation when acquiring ownership. The example covers a single refund.

```ts
import type { BusinessOperationBinding } from "@typehelm/cli/execution";
import { acquireExecutionReservation, assertLeaseParameters, defaultLeaseDurationMs,
  type ExecutionLeaseStore, type MigrationPolicy } from "@typehelm/cli/execution/node";

export async function reserve(
  leases: ExecutionLeaseStore,
  refund: BusinessOperationBinding,
  worker: string,
  migration: MigrationPolicy,
) {
  assertLeaseParameters(refund.operationId, worker, defaultLeaseDurationMs);
  return acquireExecutionReservation(leases, refund, [], worker, { migration });
}
```

A null result means another worker owns the operation. If you acquire the reservation, inspect its action, use the reserved execution helper and release it in a `finally` block. Pending attempts require reconciliation before any replacement.

## Review and settle

Use `snapshotWalletEffects` from `@typehelm/cli/execution/wallet` to copy expected amounts for display. The snapshot does not grant permission to sign. Use `executeWalletTransaction` for an interactive review and `inspectBrowserExecution` after a restart. Keep SQLite and signing credentials outside the browser bundle.

A confirmed transaction still needs an economic check. Use `createEconomicVerifier` for a transaction with known effects and `createEconomicEvidence` for historical evidence including proof claims. Preserve the original signature and stop on conflicting evidence. See [troubleshooting](adoption-troubleshooting.md).
