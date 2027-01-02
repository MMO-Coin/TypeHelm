# MMO adoption security checks

Treat a qualification report as evidence for the exact build, storage configuration and application snapshot under test. Keep external review and a live rollout decision separate from this local exercise.

## Before allowing a send

| Boundary | What to verify |
| --- | --- |
| Wallet | A fresh review binds the final transaction, intended recipient, program, amounts, fees and lifetime. Restarting before delivery cannot reuse a stored approval. |
| Sponsor | A payer can fund the fee without gaining the authority's signing rights. Changing either identity or the authority generation invalidates the reviewed request. |
| Multiple approvals | Preserve the threshold, distinct signers and generation. Reopen the original approval records before counting signatures. |
| Protected delivery | A group has one ordered review and one relay route. A relay timeout cannot trigger public RPC delivery. Verify the static tip and all members before settlement. |
| Replacement | Reconcile an uncertain submission against its original signature. Require a fresh review for a replacement and keep the earlier attempt on record. |
| Storage | Check the original scope and checksum, reject stale writers and retain unresolved rows during pruning. Limit filesystem and browser-origin access to the application. |

## Verify effects before releasing an operation

Keep imported records on hold until the binding and evidence have been reviewed. A migration digest can identify an import. It cannot prove a payout. Match the history to the expected cluster, program, signature and operation, then check balances, fees, rent and any proof receipt. A missing observation leaves work pending. Conflicting evidence must stop automatic settlement.

Use the [rollback exercise](mmo-rollback.md) to check partial publication, acknowledgement loss and damaged storage. The expanded schedules test changed inputs across all restart states. The regression suites also exercise explicit approvals, authority migration, sponsorship, disputed history and protected bundle recovery.

## Inspect the build and reports

The offline package check validates the pnpm resolution format, compares the Docker dependency lock with the package dependencies, then inspects a fresh npm archive. It checks the release file list and SDK exports and rejects private artifacts such as keypair files, SQLite journals and environment files. An integrity pin identifies a dependency. It provides no information about recently published vulnerabilities. Run a current advisory scan in an approved environment and review its findings before deployment.

Share aggregate counts, timings and digests. Keep test directories, raw browser reports, wallet details, signed packets, private source paths and debug logs local. The browser harness keeps signing keys in the test process and checks persisted storage after restart. For a production review, include the worker access policy, trusted evidence sources and the operator's procedure for handling a disputed payout.
