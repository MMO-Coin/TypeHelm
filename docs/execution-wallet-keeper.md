# Wallet approval and keeper recovery

Use one durable owner for each operation. A browser profile can coordinate its own tabs through IndexedDB. A Node service can coordinate a wallet session and a keeper through the same SQLite file. Separate databases cannot exclude each other. Never copy a pending browser row into an active keeper queue or open a memory store when a disk read fails.

## Shared execution

Bind the authenticated request with `bindBusinessOperation` from `@typehelm/cli/execution`. Reuse its original nonce and beneficiary after reconnecting. A preview ID or a new blockhash does not identify the business request.

Open `openSqliteKeeperStore` from `@typehelm/cli/execution/node` with explicit creation only during provisioning. Acquire the reservation before requesting a signature. If another worker holds it, wait. Release the reservation in a `finally` block.

```ts
const owner = await acquireExecutionReservation(store.leases, binding, [], workerId);
if (!owner) throw new Error("Operation busy");
try {
  return await executeReservedWalletTransaction(owner, { ...options, operation: binding }, review);
} finally {
  owner.release();
}
```

A disconnect or a changed account or chain cancels signing. After a disconnect, a keeper must check eligibility and obtain its own authorization for an unsent attempt. Once delivery might have happened, the keeper can inspect the original signature with a send budget of zero. Restore the request, delivery policy and effect checks from trusted application state. Keep unresolved attempts pending if history is missing.

## MMO integration

The local trading desk opts in through `typehelm.runtime` and `typehelm.identify`. It checks the exact reviewed v0 message and preserves separate guardian approval. Staged routes need separate bundle review. The Match keeper delegates opted-in refunds to the shared queue. Keep the existing application receipt and bank checks. The SDK journal records execution progress and does not replace bank history. The SDK and browser recovery tests cover v0 and v1.

## Browser diagnostics

Import `openObservedBrowserStore` from `@typehelm/cli/execution/wallet`. Its observer receives only the phase, result and elapsed milliseconds. The default open timeout remains five seconds. An open queued behind an upgrade in another tab can time out without a blocked event. Close stale connections on version changes and reopen the same profile. If storage is denied, full or unavailable, stop before signing or sending and inspect the saved operation after restoring access.

Run `pnpm qualify:wallet-recovery` with Chromium, Firefox and WebKit installed. Each engine runs ten fresh profiles per version after signing and ten after transport acceptance. Each profile restarts once. The report measures the first database open after restart. It excludes browser launch time. The command fails on a missing observation, a failed test or a retry. Use the browser suite for concurrent tabs, interrupted writes, connection invalidation, denied access, quota failures and blocked upgrades.
