# Execution failures and recovery

An interrupted wallet review and a lost RPC reply need different responses. Before submission, discard the old review and request approval for a fresh transaction. Once the journal reaches `submitting`, the packet may already have landed. Recover the original execution ID and look up its signature before deciding what happened.

## Run the qualification

Use a Linux or WSL source checkout with Node 24, the workspace dependencies, LiteSVM and the strict SBF toolchain. Build the CLI first so the worker tests can load it.

```sh
export NO_DNA=1
node node_modules/typescript/bin/tsc -p tsconfig.json
pnpm qualify:execution-recovery
```

The runner checks the current test results for every required case on v0 and v1. It rejects missing, skipped, duplicate or failed cases. The JSON summary lists the covered states, drivers, scenarios and schedule counts. Ordinary Vitest runs use a smaller sample of the journal schedules.

## What to do after an interruption

| Failure                                       | Required behavior                                                                         |
| --------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Crash before preparation                      | Recover the operation binding and create a fresh attempt.                                 |
| Crash after preparation                       | Rebuild the transaction and discard the previous review.                                  |
| Wallet review interrupted                     | Ask for approval again.                                                                   |
| Signed but still before submission            | Discard the stored signature as authority to send. Obtain fresh approval.                 |
| Crash before the RPC replies                  | Reconcile the original signature. Keep the execution pending while history is missing.    |
| RPC accepts the packet but drops its response | Match the original receipt and charge the effect once.                                    |
| RPC unavailable                               | Preserve the unknown outcome and retry the observation.                                   |
| Providers disagree                            | Mark the attempt disputed and suspend settlement until the evidence agrees.               |
| Blockhash expires                             | Check for a prior landing. Expiry alone cannot rule one out.                              |
| Duplicate worker                              | Admit one current owner and keep the operation bound after release.                       |
| SQLite write lock                             | Defer after a bounded wait and retain the previous row.                                   |
| Damaged database record                       | Stop the affected operation and preserve its row. Independent rows remain usable.         |
| Lease expires during delivery                 | Fence the old worker. The new owner checks history before taking further action.          |
| Partial proof upload                          | Verify prior receipts and the on-chain cursor. Resume at the next step.                   |
| Missing proof account                         | Check signed history and stop if the expected live cursor is missing.                     |
| Closed proof account                          | Distinguish completion from cancellation using the signed action, claim state and refund. |
| Sponsor unavailable                           | Stop before delivery. A new review needs the required signers.                            |
| Fee over cap                                  | Reject before wallet approval.                                                            |
| Wrong cluster                                 | Reject before signing or sending.                                                         |
| Stale authority generation                    | Reject the old authorization before reading the stored packet.                            |
| Unknown historical evidence                   | Keep the operation unresolved until receipt and effect checks succeed.                    |

## How to read the counts

The full run covers 10,368 journal schedules. Each combines one of 16 [execution states](execution-invariants.md), two transaction versions, three stores, three write interruptions, six read faults and six prohibited restart transitions. Each store and version pair contributes 1,728 schedules.

The write cases lose an acknowledgement, race two conditional writes or try to advance an obsolete revision. The read cases simulate an unavailable store, truncated data, a damaged checksum or a different cluster, program or session. Recovery must preserve the state, version, revision and signature. It must reject attempts to restore a live approval or move a recovered handle back into delivery. The test then applies retention pressure and checks the exact set of surviving IDs.

These are journal tests. Separate coordinator tests use controlled RPC responses, a terminated SQLite worker, local signed transfers and sponsored proofs in LiteSVM. They check payer and recipient balances, signatures, approval counts and delivery counts. The protected relay test also checks that an acknowledgement loss never sends the packet to public RPC.

IndexedDB schedules use `fake-indexeddb`. The [browser tests](execution-storage.md) cover browser behavior separately. The SQLite checks use temporary files. Process termination covers a committed row. Physical disk failure, live RPC outages and production wallet behavior remain outside this local run.
