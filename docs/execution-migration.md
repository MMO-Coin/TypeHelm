# Adopt durable transaction execution

Keep the existing proof and transaction imports. The default transaction version stays v0. Choose v1 explicitly after checking wallet and cluster support. Install the optional `@noble/hashes` peer when using execution and proof helpers.

## Bind an operation

```ts
import { createTransactionCoordinator, resumeTransactionExecution, type ExecutionId, type TransactionCoordinatorOptions } from "@typehelm/cli/execution";

export function coordinate(options: TransactionCoordinatorOptions, original?: ExecutionId) {
  return original === undefined
    ? createTransactionCoordinator(options)
    : resumeTransactionExecution(options, original);
}
```

Choose an application nonce once per economic action. Keep the scope, subject, program, genesis hash and beneficiary stable. Persist the execution ID before requesting approval. On restart, recover that ID and check historical effects. Reconcile legacy attempts before creating a binding. Separate stores cannot prevent each other from executing an action. Preserve on-chain replay protection.

## Choose a store

- On Node, import `openSqliteOperationStore` from `@typehelm/cli/execution/node`. Pass `{ create: true }` only on first use. Use `openSqliteLeaseStore` for shared ownership and `openSqliteKeeperStore` for a queue. Stop existing writers and take a backup before an explicit schema upgrade.
- In a browser, import `openBrowserExecutionStore` and `executeWalletTransaction` from `@typehelm/cli/execution/wallet`. A failed open must pause work. Keep the original operation ID across reloads.
- Use `executeProtectedTransaction` for a protected relay. Keep authorization material in the application's permit store. Read the [delivery rules](protected-execution.md) before enabling pre-signed delivery.

Start with a shadow comparison. Verify balances, fees, account ownership, refunds and historical entitlement before switching traffic. If a rollout stops, disable new submissions and reconcile every in-flight signature before returning to the prior writer.
