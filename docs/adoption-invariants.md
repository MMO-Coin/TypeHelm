# Application integration rules

A refund can reach a wallet, a keeper and a recovery process at different times. All three must agree on which obligation they are paying. The [compatibility check](production-adoption.md) preserves the SDK behavior that supports these rules. The application still has to verify the business outcome.

## Assign responsibility

| Owner | Responsibility |
| --- | --- |
| Application | Read trusted program state and choose the market, subject, action, nonce and beneficiary. Specify the expected asset, amount, accounts, authority and spending limits. |
| SDK coordinator | Bind the operation to one approved intent, plan the chosen transaction version, enforce the budget, persist progress and return evidence for recovery. |
| Wallet or authorized signer | Review the exact message, payer, signer roles, fees, tip and delivery route. Reject a changed request. |
| Keeper | Hold the current lease, check the binding and reconcile prior attempts before doing more work. |
| Program | Enforce authority, account ownership and replay protection even if clients lose local storage or use separate devices. |

Applications use the public `@typehelm/cli/execution` API. Keep `@typehelm/cli/execution/node` in the keeper process and `@typehelm/cli/execution/wallet` in the wallet integration. Private modules, fixture helpers and test-only keys stay out of application code.

## Bind one economic action

1. Read the expected genesis hash, program address, scope, subject, action and unsigned 64-bit nonce. Use the same action vocabulary across workers. For a refund, reuse the market and order even if a sponsor replaces the payer.
2. Derive `op:v1:` with [the existing encoding](production-execution.md). Persist the nonce as a decimal string without passing through a JavaScript number. A new blockhash, payer, proof encoding or transaction version cannot create a second obligation.
3. Open the shared operation journal. Check the beneficiary and any pinned transaction context separately. Reject a mismatch. Keep the original `exec:v1:` binding for the approved intent. On a competing write or lost acknowledgement, look up the winner.
4. Check account owners, writable accounts, mint, recipient, quantities and expected balance changes before approval. Include priority fees, tips, rent, transaction count and retry limits in the budget. Persist the submission state before handing the packet to a transport.
5. Verify the landed signature, transaction and resulting accounts at the required commitment. Compare actual fees, tips, rent, transfers and outstanding obligations to the approved effects. A successful RPC response alone cannot settle a refund.

## Preserve the approved route

Keep v0 as the default with its 1,232-byte limit and lookup-table support. Require explicit capability evidence for the 4,096-byte v1 path and reject lookup tables there. Check the complete signed size before sending. If a requested version is unavailable, stop and return the reason. A different message needs a new review.

F1 and F2 keep their original encodings and verification context. In the 23-sibling, 32-byte metadata examples, the proof payloads occupy 872 and 796 bytes respectively. Packet sizing also includes the transaction overhead. For staged proofs, check the session, checkpoint, authority and remaining work before resuming. An incomplete history leaves the result unresolved.

Keep the existing approval profiles at 3 of 5 for development, 5 of 9 for governance and 2 of 3 for council. Count distinct eligible approvals against the current authority and policy. Recheck them after an authority change. A sponsor can pay only within the approved limits. Protected delivery stays on the approved route. Any permitted retransmission uses the identical signed bytes while valid. Never switch to a public relay after a timeout.

## Recover before sending

Use the restart action from the saved journal. A recovered handle cannot append a new submission.

| Saved state | Restart action | Required decision |
| --- | --- | --- |
| created, planned, prepared, awaiting-signatures, signed | `fresh-approval` | Request fresh approval before any new send. |
| submitting, submitted, unknown, reconciling | `reconcile` | Check the original signature, history, expiry and effects. Missing history leaves the attempt unresolved. |
| disputed | `disputed` | Stop until conflicting evidence is resolved. |
| confirmed, finalized, failed | `verify-receipt` | Check the receipt, charges and program state, including any earlier proof steps. |
| blocked, expired, cancelled | `stopped` | Stop. Explicit replacement requires the unchanged first-step record and proof that no submission took place. |

Keep signing keys and reusable signed transactions out of the journal. A pruned binding still prevents a duplicate. Retain settled successes for 30 days and failures for seven days by default, subject to the 1,000-record limit. Preserve unresolved operations.

SQLite v1 holds execution and operation records. The v2 lease layout and v3 keeper queue use fenced ownership. The default lease lasts 30 seconds with a 10-second heartbeat. Stop on lost ownership or clock regression. IndexedDB keeps `typehelm-execution` and `typehelm-business-operations` at version 1 in separate databases. A browser database and a keeper database cannot coordinate by themselves.

## Rollback and release criteria

Before changing dispatch, compare proposed effects against the same application input without signing or sending a second transaction. Block the change on an unexpected rejection, changed recipient, missing receipt, duplicate payout or unexplained balance difference. The [reference report](production-adoption.md) records the one expected version-specific oracle difference.

To roll back, pause new work, preserve journals and reconcile every potentially submitted attempt. Return dispatch to the prior owner only after checking outstanding bindings and lease ownership. Never clear the store, reset a nonce or switch the payer to force a retry. Keep unresolved work paused for review.
