# Troubleshoot an SDK adoption run

| Symptom | Check | Next step |
| --- | --- | --- |
| The archive check rejects a declaration | Compare the built SDK with the pinned public signatures. | Rebuild from a clean checkout. Keep the compatibility fixtures unchanged. |
| A wallet bundle imports SQLite | Look for a runtime import of `@typehelm/cli/execution/node`. | Move reservation and keeper code to Node. Import portable review types with `import type`. |
| A reservation returns null | A worker already owns one of the requested operations. | Wait for ownership and reopen the original journal. |
| Storage reports `JOURNAL_UNAVAILABLE` | Check disk access, database locks and the busy timeout. | Pause sends until the journal can be read consistently. |
| Recovery reports `RECOVERY_REQUIRED` | Check imported holds, prior signatures and missing evidence. | Reconcile the original attempt. Keep unknown submissions on hold. |
| The beneficiary or generation changed | Compare the full operation binding and saved intent. | Stop and obtain a fresh review through the authority migration procedure. |
| A relay returns no receipt | Check every member signature and its position in the landed block. | Use protected bundle recovery on the same route. Never retry through public RPC. |
| A transaction landed but settlement is pending | Compare fees, rent, balances, program state and proof evidence. | Restore missing history. Escalate conflicting observations for review. |

For a private run, verify that the MMO checkout targets the installed compiler version. The older comparison runner expects a different source snapshot. Keep the application source, browser profiles and raw diagnostic logs local. Share the archive hashes and aggregate results when reporting a failure.

See [candidate checks](adoption-qualification.md) and [rollback](mmo-rollback.md).
