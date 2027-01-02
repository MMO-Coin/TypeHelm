# Execution security review

The application owns the operation nonce, trusted cluster, program, authority generation and expected effects. Validate those inputs before asking a wallet for approval. Keep the sponsor's spending limit separate from the beneficiary's entitlement. A new fee, payer or signer set requires a new review.

| Boundary | Check |
| --- | --- |
| Wallet | Verify the exact message and each required signature. Discard reviews after disconnect or restart. |
| Authorization | Enforce the original threshold and authority generation. Store a single-use permit separately from the journal. |
| Delivery | A protected channel stays protected. Reconcile the original signature when acknowledgement is lost. |
| Ownership | Fence a worker after lease expiry. Verify previous attempts before takeover. |
| History | Treat imported evidence as a hint. Require coverage and verify amounts, beneficiaries and account changes independently. |
| Diagnostics | Log the projected report. Keep signed packets, RPC credentials and raw errors out of logs. |

Use a private local directory for SQLite and its sidecar files. The Node driver requests mode 0600 when creating a database. Check permissions on existing files and restrict the Windows directory ACL separately. Back up the database consistently and test recovery before moving a worker. Browser storage belongs to the origin and may be cleared. Keep a separate record of outstanding business IDs.

The local review covers the [recovery cases](execution-failure-matrix.md), dependency advisories, installed package exports and consumer tests. It does not assess a production relay, wallet custody, host permissions or deployed application replay protection. Arrange an independent review before using real funds. Authority migration, approval thresholds and existing entitlements remain application decisions.
