# Recover an interrupted MMO migration

Run `pnpm qualify:mmo-rollback` after building TypeHelm. For the compiled Match program, use the [isolated MMO build](mmo-adoption.md) and pass its path to `node scripts/qualify-mmo-rollback.ts --mmo-root "$MMO_COPY"`.

The command exercises three interruptions on both v0 and v1. Each case starts with the same three kinds of legacy records. The original submitted refund has no available history and must stay on hold throughout.

| Interruption | What recovery must show |
| --- | --- |
| Partial migration | The holds were published but the candidate never took ownership. Reopen in disabled mode, inspect the import and verify legacy reads. Return to legacy with zero approvals, zero sends and unchanged balances. |
| Lost acknowledgement | The bank accepted the refund before the transport failed. With history hidden, recovery stays pending and refuses the legacy writer. Once history returns, verify the original signature and settlement. |
| Damaged local journal | Reject the damaged payload. Restore a checked SQLite backup to a fresh path, retain the damaged copy and reconcile the original attempt. |

## Read the result

Expect six results with `mode` set to `legacy`. The two partial runs report `unchanged`. The other four report `matched`, one approval and one send each. Those counts include the initial submission. Recovery has no signing callback and its transport rejects sends.

Returning to legacy permits work on eligible operations only. A verified payout stays consumed even if the old journal still describes a missed request. A missing receipt, changed authority generation or inconsistent checkpoint blocks the handoff. Keep the original journal, reviewed holds and control record together. Never clear a hold just because a request timed out.

The exercise reopens the original confirmation state on another copy and compares it with the captured records. It checks the SDK journal for the original signature and finalized status, then compares the refund against the independent reference. Only the disposable test data is removed after the exercise. The command does not repair a live database.
