# Execution invariants

Use these rules with the [execution specification](production-execution.md). They describe the P2.14 contract that P3.1 checks. The host application supplies trusted policy and verifies the economic result.

## Before review

- Bind the expected genesis, program, authority, beneficiary, payer, authority generation when provided, policy and ordered instructions or authenticated proof inputs. Preserve the existing `exec:v1:` identity format. Keep the blockhash and prepared message digest with the attempt.
- Preserve the wire ceilings of 1,232 bytes for v0 and 4,096 bytes for v1. Count every signer slot. A stricter deployment limit wins. Reject address lookup tables on v1. Keep v0 compute instructions separate from v1 resource fields.
- Check F1 and F2 independently of the transaction version. For the frozen 23-sibling, 32-byte metadata case, preserve the 872-byte F1 and 796-byte F2 payloads. A verified checkpoint reduces the claim payload to 328 bytes. These figures exclude the discriminator. Authenticate the network, market, tree, policy, checkpoint, relevant selectors and validity window before accepting reconstructed context.
- Keep the original signer roles and account privileges. Sponsorship pays approved costs and grants no claim rights. Never transfer historical entitlement by replacing the signer in a proof.
- Review the exact bytes after simulation. Stop for a changed account, instruction, price limit, authority, route or fee beyond the approved scope. A replacement message needs fresh approval.

## Delivery and evidence

Only the original live handle can enter the retry loop. Check the stored revision before each send. Stop if storage is unavailable or another writer has advanced the row. A protected route stays on its selected channel. Retry only the identical signed packet within its lifetime and attempt budget after the required history and claim checks.

Once submission could have occurred, keep the original signature. An expired blockhash cannot rule out an earlier landing. A timeout, a missing record or an unavailable provider leaves the outcome unresolved. Conflicting evidence requires investigation. Reconcile a failed landing's fees without crediting a successful claim.

Check the receipt against the selected version, signature, slot, commitment and outcome. Verify the actual account effects before settling. A closed session account alone cannot distinguish a finished claim from cancellation. Reconcile the refund against the original funder.

## Restart actions for schema 1

| Stored status | Journal action | What the caller can do |
| --- | --- | --- |
| `created`, `planned`, `prepared`, `awaiting-signatures`, `signed` | `fresh-approval` | Refresh the inputs and request approval again. A stored signature cannot restore a live handle. |
| `submitting`, `submitted`, `unknown`, `reconciling` | `reconcile` | Observe the original signature and relevant accounts. Never treat a missing response as permission to replace the packet. |
| `disputed` | `disputed` | Stop delivery. Resolve conflicting evidence before continuing observation. |
| `confirmed`, `finalized`, `failed` | `verify-receipt` | Check the receipt and effects. Advance a proof only when the previous step succeeded and its cursor agrees. |
| `blocked`, `cancelled`, `expired` | `stopped` | Stop this attempt. Check outstanding costs and cleanup obligations. |

## Storage and retention

A schema 1 row stores a SHA-256 checksum, a colon and a canonical JSON body. Preserve decimal strings for unsigned 64-bit fields. Replay the ordered events, checking the attempt identity, revision and receipt. The checksum detects accidental damage. A writer with storage access can replace both fields.

- Compare and replace the complete previous row atomically. A stale write returns `EXECUTION_ALREADY_ACTIVE`. Preserve the winning row.
- Report `JOURNAL_UNAVAILABLE` when storage cannot commit. Report `JOURNAL_CORRUPTED` for invalid checksums or unsupported row schemas. Preserve unreadable data for investigation.
- Keep keys, wallet objects, RPC credentials, raw witnesses and signed packets out of the journal. Treat CSV and JSONL imports as unverified hints.
- Default retention keeps eligible finalized rows for 30 days and other eligible terminal rows for seven days, subject to a 1,000-row settled cap. Pending, disputed and merely confirmed rows survive quota pressure. For a proof with a session address, retain the row until a finalized finish or cancellation, except for cancellation before opening.

See [journal drivers](execution-storage.md), [recovery](execution-recovery.md) and [execution fees](execution-fees.md) for caller examples.
