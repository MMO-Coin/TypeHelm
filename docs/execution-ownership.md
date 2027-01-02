# Sharing execution ownership across workers

Use one SQLite file for the wallet service, keeper and recovery workers on a single host. Open a separate connection in each process. A lease limits who can write or deliver an attempt. The operation journal records whether an earlier attempt may already have reached the network.

## Reserve the whole transaction

Choose one primary economic operation for the journal. List every other obligation the same transaction can satisfy in `related`. For example, a split deposit that credits two positions uses one primary deposit request and one related request. Use the same primary on every retry. A later deposit needs its own economic nonce.

The SDK accepts up to 64 distinct operations from one cluster per reservation. It checks the beneficiaries and sorts the operation IDs before taking the SQLite write lock. A busy member returns null without acquiring any member. A storage error stops admission. Wait for a later poll in either case. No wallet prompt or RPC call belongs inside the SQLite transaction.

```js
import {
  acquireExecutionReservation,
  executeReservedTransaction,
  openSqliteKeeperStore
} from "@typehelm/cli/execution/node"

const queue = await openSqliteKeeperStore(databasePath)

async function dispatch(job, workerId, policy) {
  const owner = await acquireExecutionReservation(
    queue.leases, job.operation, job.related, workerId, policy
  )
  if (!owner) return "deferred"
  try {
    return await executeReservedTransaction(owner, job, job.approve)
  } finally {
    owner.release()
  }
}
```

Create the database once with `{ create: true }`. Reopen the existing file on restart. The v2 lease store also supports reservations without a queue. For an imported market, set `policy.migration` to the reviewed file's path and digest on every worker. See [legacy journal migration](execution-data-migration.md) for fresh review of unsent requests. An unresolved secondary operation blocks the entire group.

The first journal write commits the primary binding and all membership markers together. Grouped rows use a versioned prefix in the existing lease payload. Single-operation payloads and SQLite table definitions stay unchanged. Before that write, releasing the lease frees all members. Afterwards, only the original primary and complete set can reopen the execution. Reordering secondary operations is safe. Changing a beneficiary, omitting a member or moving a member to a different transaction stops admission. A pruned journal still holds its membership.

## Recover a worker

Use unique worker names for diagnostics. A new generation fences a stale worker even when a process reuses its name. The default lease lasts 30 seconds and renews every 10 seconds. Each renewal, journal write and release checks every member. Pass the owner's signal to long-running work and stop on lost ownership. A worker that lost its lease cannot recall bytes already handed to a transport.

| Observed state | Next step |
| --- | --- |
| No journal | Check eligibility and request approval. |
| Prepared or signed without a send marker | Rebuild the original intent and request fresh approval. |
| Possible submission | Reconcile the original signature. Missing history leaves the result pending. |
| Landed or failed | Verify the original receipt, charges and resulting effects. |
| Disputed, stopped or pruned | Hold for review. |

A recovery worker can call `executeReservedTransaction(owner, job)` without an approval callback. That path refuses new work and unsent replacements. A successful takeover never grants signing authority.

Use `createReservationKeeper(options, policy)` for scheduled transactions. Enqueue the related operations with the task. The resolver must supply the same set when the worker restarts. The queue stores operation descriptions only. Keep secrets and signed bytes outside the queue. Close the queue after shutting down the keeper.

## Limits and verification

Upgrade all writers before enabling grouped jobs. An older client cannot interpret a grouped payload. Route every client through the same ownership service. Independent browser databases, separate SQLite files and workers that bypass the service cannot enforce a shared lease. Keep on-chain replay checks and verify the actual recipient and amounts before accepting settlement.

After building the SDK, run `pnpm test:execution-reservation`. The tests race 2, 8 and 32 processes, interrupt a write between members, and check takeover before and after delivery on v0 and v1.
