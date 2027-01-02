# Importing a legacy execution journal

Use this procedure on a closed copy of one market's recovery database. It produces a private file of execution holds and receipts. The original database, wallet history and signed permits stay where they are. Importing a receipt cannot sign, submit, refresh or retry a transaction.

## Prepare the snapshot

Pause the old writer and keep it paused during inspection and cutover. Make a consistent SQLite backup with the application or SQLite backup API. Verify the backup opens independently. Copying a live database without its outstanding WAL can lose submissions. Keep the original database, its required files and the recovery keys under the existing backup policy.

The MMO reader accepts a standalone file up to 128 MiB with no WAL, SHM or rollback journal. Supply the expected market scope from trusted configuration. Use the application's authenticated wallet reader to supply only the pending review ID, interrupted IDs and history when that wallet is in scope. Never pass a device file, key or signed packet.

## Inspect and reconcile

Import the migration functions from `@typehelm/cli/execution/node`. The MMO adapter lives in the application's `integration/typehelm-migration.mjs`. It reads the submission checkpoint, Match receipt checksums and permit metadata without opening a writer. Other applications can call `inspectExecutionMigration(sourceDigest, records)` directly with a SHA-256 snapshot digest and stable record keys.

```js
const inspected = await inspectLegacyJournal(snapshot, { scope, resolve, wallet })
const reconciled = await reconcileExecutionMigration(inspected, readHistory)
const report = migrationReport(reconciled)
```

Only log the aggregate report. Keep the plan private. The resolver must match each hint to an authenticated application record and return its economic fields. It may supply an original signature for a receipt that lacks one. A transport fingerprint cannot establish the owner or nonce. Return no mapping if the association is uncertain.

The history reader must independently verify the original transaction, inclusion and effects. It receives the exact signature, operation ID and beneficiary. Return complete finalized evidence with the verified receipt digest and fee in lamports. Success requires E4 or E5. A proven failure can use E3. The SDK checks the returned binding and evidence level. The host is responsible for trustworthy readers and the actual effect checks. Return null if history is missing.

| Source state | Handling |
| --- | --- |
| Created, prepared or signed and demonstrably unsent | Start a fresh review. Rebuild the transaction and collect new approvals. |
| Submitted, uncertain, processed or expired | Check the original signature. Expiry alone cannot establish non-delivery. |
| Confirmed or finalized | Check effects and preserve both receipt digests. |
| Failed | Retain fee evidence. Hold conflicting outcomes for review. |
| Disputed, corrupt or unmapped | Keep the source intact and investigate. An unmapped row pauses the entire store. |

Treat interrupted wallet reviews and permits as uncertain. The reader quarantines multi-member bundles for manual reconciliation. A missing submission checkpoint also stops admission. Check the source inventory for missing historical records before enabling any writer.

## Apply and restart

Review the counts, pin the report digest separately and use a new private path on a local filesystem that supports hard links. Only the explicit apply step publishes the file.

```js
applyExecutionMigration(reconciled, destination, approvedDigest)
const guarded = openMigratedOperationStore(store, destination, approvedDigest)
```

Use the guarded store for every operation journal and coordinator in that scope. Direct use of the underlying store bypasses the holds. Reopen the same file with the pinned digest after restart. A missing or changed file stops startup. A repeated apply accepts identical content and refuses replacement. An interrupted write can leave a private pending file. Rerun the same reviewed import and ignore pending files.

All imported operations start blocked. Only after an independent review of an unsent request may the operator pass its business operation ID in the fourth argument to `openMigratedOperationStore`. The normal coordinator still requires approval and checks the beneficiary. A second unresolved or settled record for the same ID keeps the hold in place. Journal pruning leaves the import intact.

When more evidence arrives, use `readExecutionMigration(destination, approvedDigest)` and run reconciliation again. Publish the newly reviewed result at a different path. Preserve the previous file and digest. To abandon the import, keep dispatch paused and reconcile all outstanding work against the original journal before returning ownership. Never delete a hold to force a retry.

Run `pnpm test:execution-migration` and `pnpm qualify:execution-migration` after building the SDK. The rehearsal uses a temporary database and synthetic history. The private MMO qualification also exercises the application's actual checkpoint writers.
