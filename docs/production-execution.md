# Production execution specification

P3.1 freezes the behavior of the P2.14 local package candidate, `@typehelm/cli` 0.60.0. Applications keep their current imports and defaults. This stage adds offline checks. It changes no transaction, proof, account layout or running service.

## Who decides what

| Component | Inputs and obligations | Result |
| --- | --- | --- |
| Application | Choose the program, expected genesis, authority, payer, beneficiary, ordered instructions, account privileges, delivery channel and spending limits. Authenticate claim context independently. | An approved scope and the original inputs needed after a restart |
| [Transactions](transaction-architecture.md) | Check capabilities, construct the selected message, estimate the signed size, simulate, quote fees and verify signatures. | One prepared message and its signed packet |
| [Wallets](execution-wallets.md) | Check the selected accounts and chain, present the simulated transaction and collect each required signature. | Approval for one message while the wallet session remains valid |
| [Protected delivery](protected-execution.md) | Use the approved relay, check the application permit when required and reconcile the original signature. | Separate relay evidence and transaction outcome |
| [Historical evidence](execution-evidence.md) | Match finalized history to the original operation, check coverage and reconstruct the expected account changes. | A read-only assessment for the coordinator |
| [MMO execution shadows](mmo-execution.md) | Replay the same operation on three disposable banks and compare the signed instructions, charges and account changes. | An offline comparison report |
| [Proofs](proof-planning.md) | Compare eligible routes under the pinned format, version, signer set, cache state and resource limits. | A direct claim or an ordered set of steps |
| [Execution](execution-architecture.md) | Track the current attempt, commit transitions, enforce budgets and reconcile receipts. | A journal entry, recovery action and, for coordinated claims, a verified progress cursor |
| Application and program | Enforce role, nonce and replay rules. Compare observed account changes, token amounts and refunds with the intended effects. | An application decision to settle, wait or investigate |

Use the proof coordinator for proof sessions. For an operation that fits in one transaction, use `createTransactionCoordinator` from `@typehelm/cli/execution`. An execution ID identifies the approved inputs. A different payer, instruction or policy can yield a different ID for the same intended payout. The application must check earlier attempts and the program's replay protection.

## Business operations in P3.2

Consider two workers trying to refund the same order. One uses the original payer on v0. The other has a sponsor on v1. Both workers must identify the refund from the same market, order and economic nonce. A rebate on that order has its own action and can proceed separately.

The [operation journal](execution-migration.md) preserves the existing `exec:v1:` algorithm.

1. Supply the expected genesis hash, program address, scope address, subject address, action, nonce and beneficiary from trusted application state. Choose a stable scope and subject such as the market and order accounts. Use the same action vocabulary across clients. Action names contain up to 64 lowercase ASCII letters, digits and single separating hyphens, starting with a letter.
2. `deriveBusinessOperationId` hashes the UTF-8 JSON array `["typehelm:business-operation:v1", genesisHash, programAddress, scope, subject, action, decimalNonce]` with SHA-256 and prefixes the lowercase hex digest with `op:v1:`. The nonce is an unsigned 64-bit integer encoded as a decimal string. Payer, bid, version, proof encoding and blockhash stay outside the key. A different beneficiary conflicts with the saved binding.
3. Open `createOperationJournal(store, operation)`. Pass its `operationId` as the original intent or proof request's operation ID. Use this journal for the entire operation. The application must still check the instruction accounts, amounts, recipient and expected effects against the approved scope.
4. The first successful `begin` commits the binding and the schema 1 row together. On contention or a lost acknowledgement, call `lookup()` and recover the winning execution ID. A reported status can guide reconciliation. It cannot prove settlement or authorize a send.

| Observation | Required action |
| --- | --- |
| Already bound, including a confirmed or finalized attempt | Use the original execution. Check the receipt and the resulting program state. |
| Submitting, submitted, unknown, reconciling or disputed | Resolve the original signature and effects. A new payer cannot replace the attempt. |
| Cancelled, blocked or expired before any send on the first step | A caller can explicitly supply `replaceUnsent` with the original execution ID when opening another view. The exact prior row must still match at commit. The new attempt starts without approval. |
| Failed landing, later proof step or pruned row | Replacement remains blocked. Investigate the outcome, costs and any remaining session state. |

Each journal view lists and prunes a single operation. Pruning an eligible row leaves a compact binding that prevents reuse. Closing the view leaves the shared store open. Close the store separately. Memory storage lasts for one process. IndexedDB uses a separate database named `typehelm-business-operations` by default. No legacy records are migrated automatically.

Reconcile older attempts before opting in. Every participant must use the same scope rules and store. Separate devices, deleted storage or clients using the original journal can bypass local coordination. The program still needs its own replay checks. Run `pnpm test:operation` with the local SBF toolchain to exercise both stores and signed proof recovery.

## Single transactions in P3.3

`createTransactionCoordinator(options)` reserves one business operation in the shared store. It accepts one or more ordered instructions in a single packet. Supply uncompressed account addresses and roles, a fee payer address, the authority, spending policy and a qualified RPC. Keep signer callbacks out of the request. The authority must sign, even when a sponsor pays.

The default is v0 with confirmed commitment. Select v1 explicitly. Address lookup tables work only on v0. Choose RPC delivery or supply a protected adapter and a stable, non-secret `protectedChannel` name. The application must map that name to the same service on restart. A relay failure never switches delivery to public RPC.

1. Save the returned `executionId` and retain the trusted inputs. If the first write succeeded but the caller lost the response, use `createOperationJournal(store, operation)` and `lookup()` to find the ID.
2. Call `prepareExecution()`. It simulates the message, checks the spending limits and records the review before the wallet opens. Inspect `reviewExecution()` for the beneficiary, ordered instructions, authority, delivery route, exact message, required signers and quote. Check the recipient, amounts and account roles against the order before approving.
3. Pass the original review and signers to `submitExecution(review, signers)`. Alternatively, `execute(approve)` passes the review to your callback and expects the approved signers back. To decline, call `cancelTransactionExecution()` while idle before signing. Cancellation retains the operation binding.
4. Read `getExecutionStatus()` for the application outcome. Use `reconcileExecution()` to check an unresolved send again. The journal status describes the transaction on the network. It can say `confirmed` while the application still reports `pending` or `disputed`.

Implement `verifyEffects(transaction, signal)` as a repeatable, read-only check. For a refund, verify the right order, recipient and amount from trusted history or program state. Return `verified` to complete the operation, `unknown` to keep it pending or `mismatch` to dispute it. A timeout or unavailable account leaves the outcome pending. A failed transaction still incurs its network fee and skips the success check.

`budget.quote` separates the network fee, tip and estimated rent. Supply an upper bound in `rentLamports` for programs that create accounts and check actual rent in the effect verifier. The coordinator cannot infer arbitrary program transfers or rent from the message. It checks the historical network fee and recognized tip transfers against the quote. Missing fee evidence keeps the operation pending.

### Restart after an interruption

Call `resumeTransactionExecution(options, executionId)` with the original operation and settings. The store binds a digest of the version, commitment, route, resource settings and fee limits to the operation. The original journal rows and unpinned operation envelopes keep their existing encoding.

| Last durable state | What the coordinator does |
| --- | --- |
| Created through signed, before the submitting write | Atomically starts a fresh attempt. The old review expires. Ask for approval again. |
| Submitting or later, including a lost send response | Checks the original signature. It never requests a replacement signature or sends again after restart. Only the original live attempt can retry the identical packet. |
| Confirmed, finalized or failed | Reads the signed packet and checks the slot, program, resolved accounts, privileges, outcome and charges again. A successful landing also needs fresh effect evidence. |
| Cancelled | Returns `cancelled` without opening a wallet. |

Run `pnpm test:transaction-execution` in a checkout with LiteSVM. The signed transfer tests check payer and recipient balances after a lost acknowledgement. The adapter supplies fee and simulation metadata missing from the local RPC. The restart tests use a test IndexedDB implementation and simulated RPC responses.

## SQLite execution storage in P3.4

For a Node process that must recover after a restart, use `@typehelm/cli/execution/node` with a local database in a private directory. It uses Node's built-in `node:sqlite`. The browser entry points, memory and IndexedDB stores keep their existing behavior.

Create the database once during setup. The parent directory must exist. The exclusive create fails if the file already exists.

```ts
const store = await openSqliteOperationStore(path, { create: true });
store.close();
```

During normal startup, open the same path without `create`. A missing file stops recovery. Investigate the missing state before continuing. Never initialize an empty store in response to a failed open.

| Use case | Open and close |
| --- | --- |
| Single transaction | Pass `await openSqliteOperationStore(path)` as the coordinator's `store`. Keep it open through submission and reconciliation. |
| Proof bound to a business operation | Open the operation store and pass it to `createOperationJournal(store, operation)`. Closing the journal leaves the borrowed store open. Close the store after all users finish. |
| Existing standalone journal | Use `await openSqliteJournal(path)` and close the journal when done. For a custom journal clock, pass `await openSqliteStorage(path)` to `createExecutionJournal`. |

The database keeps standalone execution rows and business operations in separate tables. They share no duplicate guard. Use the same operation store and scope across workers for a given payout. There is no automatic import from other stores.

Each conditional write compares the entire previous value in one SQLite statement. A binding includes the checked journal row, so the reservation and attempt commit together. Pruning a bound row preserves its operation ID. On a lost write acknowledgement, reopen the store and look up the operation before proceeding. Recovery still requires the original inputs and the receipt and effect checks described above.

The adapter uses write-ahead logging and full synchronous commits. Keep the database and its sidecar files together on local storage. Use SQLite-aware backups or close all connections before copying. The driver runs synchronously, including lock waits. `busyTimeoutMs` accepts integers from 0 through 5000. Lease stores default to 5000 ms and journal stores default to 250 ms. Set it to zero to fail immediately on lock contention. A lock timeout reports `JOURNAL_UNAVAILABLE`. An incompatible file or a damaged row reports `JOURNAL_CORRUPTED`. Neither error authorizes a resend.

Run `pnpm build` and then `pnpm test:execution-sqlite` with the local SBF toolchain. The tests reopen the archived rows, race two Node processes and interrupt proof execution after a signed packet lands.

## Worker ownership in P3.5

When two Node processes detect the same refund, both must use the same local SQLite file and business operation ID. One worker can hold the lease. The other gets `null` and should leave the operation alone. Separate databases and standalone execution journals do not share this protection.

Use `openSqliteLeaseStore` from `@typehelm/cli/execution/node`. The database schema version is independent of the Solana transaction version.

| Database | How to open it |
| --- | --- |
| New file | Call `openSqliteLeaseStore(path, { create: true })` once. |
| Existing P3.4 file | Stop all writers and take a consistent backup. Call `openSqliteLeaseStore(path, { upgrade: true })` once. The one-way upgrade moves operation envelopes into the lease table in one transaction. Standalone journal rows stay in place. |
| Normal startup | Call `openSqliteLeaseStore(path)`. The old unguarded operation store cannot write to this schema. |

Call `acquireExecutionOwnership(leases, operation, workerId)` from `@typehelm/cli/execution/node`. Use a short, non-secret worker name. The default lease lasts 30 seconds and the heartbeat renews it every 10 seconds. Each acquisition increments the generation, even when a worker reuses its name. Each renewal changes the revision. A stopped worker cannot renew, release or update a newer generation.

For a single transaction, pass the returned store directly to the coordinator. Keep the lease through the last observation and release it in a `finally` block. For example, inside a worker that already has the trusted transaction options and approval callback, use this pattern.

```ts
const owner = await acquireExecutionOwnership(leases, options.operation, workerId);
if (!owner) return;
try {
  const abortSignal = options.submission.abortSignal;
  const submission = {
    ...options.submission,
    abortSignal: abortSignal ? AbortSignal.any([abortSignal, owner.signal]) : owner.signal,
  };
  const scoped = { ...options, store: owner.store, submission };
  const coordinator = owner.existing
    ? await resumeTransactionExecution(scoped, owner.existing.executionId)
    : await createTransactionCoordinator(scoped);
  return await coordinator.execute(approve);
} finally {
  owner.release();
}
```

For a proof, open `createOperationJournal(owner.store, operation)` and use its operation ID. When a binding exists, use the original ID with `resumeProofExecution`. Treat a pruned binding as a reason to stop and investigate. Close the shared lease database only after all owners finish.

An expired lease lets a new worker inspect the operation. It never authorizes another payment. If a worker pauses after recording `submitting`, the next worker reconciles the original signature even if no RPC can find it yet. If the packet already landed, verify its effects before continuing. SQLite cannot recall a packet handed to the network.

The driver checks the generation, revision, expiry and prior envelope under one write lock. It samples the clock after acquiring the lock. A clock reading earlier than the saved observation blocks progress until the clock catches up. A missed renewal aborts the owner's signal. Stop using that handle and recover from the stored operation. Keep the system clock stable and leave enough time for synchronous SQLite waits and event loop delays.

After building the checkout, run `pnpm test:execution-lease` with the local SBF toolchain. The suite exercises 2, 10 and 100 worker connections across ten processes, forced worker exit, clock changes and proof recovery.

## Keeper scheduling and recovery in P3.6

Use `createKeeper` from `@typehelm/cli/execution/node` when several workers share one local SQLite file. The application decides which refunds, settlements and observations are due. The keeper schedules them and uses the existing transaction and proof coordinators for delivery and recovery.

Open a new file once with `openSqliteKeeperStore(path, { create: true })` from `@typehelm/cli/execution/node`. To add the queue to a P3.5 database, stop the workers, back up the database and open it once with `{ upgrade: true }`. This one-way change adds a table in schema 3. For a P3.4 file, complete the lease upgrade first. Existing operation bindings remain intact. Enqueue any earlier unfinished operations from trusted application state.

On normal startup, supply a synchronous `resolve(id)` function that looks up the original operation and its execution options in your application. The database stores the public operation fields, scheduling settings and progress. Keep credentials, signers and callbacks outside it. Rebuild the resolver before polling after a restart.

```ts
const store = await openSqliteKeeperStore(path);
const keeper = createKeeper({ store, workerId, resolve, concurrency: 4, perMarket: 1 });
try {
  const admission = await keeper.enqueue(refundTask);
  if (admission === "full") await retainForLater(refundTask);
  const events = await keeper.poll({ reads: 256, sends: 2 });
  report(events);
} finally {
  await keeper.shutdown();
  store.close();
}
```

For continuous operation, use `keeper.start(budget, intervalMs, report)` in place of a single poll. It returns a promise for the loop and waits 500 ms by default after each poll. Handle failures from that promise. A shutdown handler should await `keeper.shutdown()` before closing the store. A poll already in progress shares its result with overlapping calls.

### Selecting work

- Give a task a stable operation ID through its business inputs. Use the same `operation.scope` for a market across workers. A repeated queue entry returns `duplicate`. Conflicting settings for that ID raise an error. At the default capacity of 256, the queue returns `full` and keeps previously accepted tasks.
- Use `critical` for urgent refunds, `high` for safety updates and settlements, `normal` for routine work and `background` for history or cleanup. The keeper promotes unresolved and interrupted work and considers the nearest deadline first within a priority. After 30 seconds of waiting, eligible tasks get a turn in age order. Set `expiresAt` in Unix milliseconds.
- Run all workers with the same capacity and concurrency settings. By default, up to four tasks can run at once across the database, with one per market. Each worker reserves its own RPC and send budgets for each poll. Allocate those budgets across workers if they share a provider quota.
- Set `readLimit` high enough for the entire step, including simulation, witnesses, receipt checks and earlier proof steps. Defaults are one read for a read task and 64 for a transaction or proof. Work that cannot fit waits for a later poll. Each task can send at most one packet per poll. An incremental proof yields between steps.

### Application checks and recovery

A `read` task supplies an idempotent `run(context)` callback. It may run again after an interruption. A `transaction` or `proof` task supplies coordinator options, an approval callback and a repeatable `eligible(context)` check. For example, return false when the oracle observation required by a settlement is stale. The keeper checks eligibility before preparation and around approval. The program must enforce the condition at execution. Use `context.read` for application reads and honor the abort signal. The keeper can meter SDK RPCs and reads through this helper. Calls made independently by application code are outside its budget.

The queue reserves work under the operation lease before a callback runs. If a worker dies, the next owner checks the original journal. A pending send can reconcile with zero send budget, even after the deadline or an oracle change. A missing receipt keeps the task pending. A confirmed packet still requires application effect verification. Shutdown cannot retract a packet already handed to the network.

Retries start at one second and double up to one minute. The default task timeout is 30 seconds. Eight consecutive execution errors pause a task. Pending receipt checks continue at a capped interval. A declined approval or disputed outcome also pauses work. Inspect `store.list()` and the original evidence before calling `store.retryPaused(id)`. Reopening a task preserves its execution binding.

Run `pnpm build` and `pnpm test:keeper` with the local SBF toolchain to exercise queue limits, timing, recovery and signed proof flows.

## Browser persistence and recovery in P3.8

Use `openBrowserExecutionStore` and `inspectBrowserExecution` from `@typehelm/cli/execution/wallet`. The browser store uses the existing IndexedDB operations database. Keep the same origin and database name across tabs and restarts. Pass the store to the transaction coordinator or [wallet adapter](execution-wallets.md) and close it in a finally block when that operation finishes.

For a new order, keep a trusted reference to the operation and its original options outside browser storage. Record the execution ID when the review opens. On a return visit, call `inspectBrowserExecution(store, operation, expectedExecutionId)`. The ID is optional if the application lost it before recording the review. Inspection never signs, sends or replaces the row.

| Result | Application response |
| --- | --- |
| `fresh-approval` | Ask the user to resume. Pass the saved execution ID to `executeWalletTransaction` for fresh simulation and approval. A signature in the journal cannot authorize a send. |
| `reconcile`, `verify-receipt` or `disputed` | Call `resumeTransactionExecution` with the original options and ID. Check the original signature and effects. If evidence is unavailable, keep the operation pending and retry observation after reconnection. |
| `stopped` | Show the recorded outcome and stop. |
| `recovery-required` | History is missing or pruned. Check trusted program state and independent records before deciding what to do. Never start a replacement based on an empty database. |

An open blocked by another tab times out after five seconds by default. Set `timeoutMs` to change that limit. A late connection closes automatically. On `JOURNAL_UNAVAILABLE`, resolve the permission, quota or upgrade problem and reopen the same database. Preserve corrupt or conflicting evidence for investigation. A second tab that loses the atomic write should inspect the winner. The program still needs replay protection across devices, browser profiles and storage resets.

### Run the browser checks

Install the test browsers with `pnpm exec playwright install chromium firefox webkit`. Run `pnpm test:execution-browser` from the repository root. The suite typechecks and builds a local page, then exercises real IndexedDB in three engines. It closes and reopens the same profile after signing and after simulated acceptance. Separate cases cover reloads, competing tabs, denied storage, blocked upgrades, deletion, wallet disconnects and offline recovery. The quota test injects a write error. Another test aborts a real transaction after the put succeeds.

The test wallet signs in the test process. A local RPC fixture verifies signatures and counts deliveries. The browser verifies signatures independently and loads the Solana Ed25519 polyfill only when native verification is unavailable. Both Playwright and the polyfill are development dependencies. These tests provide local evidence for the browser workflow. Each real wallet and RPC combination still needs separate qualification.

## Execution sequence

1. Pin the cluster and check the capabilities of each required signer and endpoint. Keep the generated client's v0 default. Select v1 explicitly or through an eligible, opt-in planner. Reject an unsupported pin.
2. Derive the execution ID from a snapshot of the original intent. Save the ID and retain the trusted inputs separately. Record the version, step, step index and attempt. Both counters start at zero.
3. Estimate the complete packet, simulate and check the final resource limits, base fee, priority fee, tips and rent. Show the exact message and expected effects for review. Persist the awaiting-signatures state before opening the wallet.
4. Verify the signatures against the reviewed message. Commit the submitting state before delivery. A lost acknowledgement can leave a successful send in this state.
5. Reconcile using the original signature and cluster. Compare the observed message, program, slot, commitment and outcome. Check the application effects separately. For a proof session, verify earlier receipts and the on-chain cursor before advancing.
6. Record the outcome and actual charges. Check the original funder's refund before treating a temporary account as settled. Preserve any unresolved attempt for [recovery](execution-recovery.md).

The [execution invariants](execution-invariants.md) define when to stop, how to reopen a row and which records can be removed.

## What the baseline covers

The reviewed P2.14 tarball had SHA-256 `33b9bf6844ac55c742b187a978925d1c1d6badd16fc00c7a95331a574168efde`. Its version alone cannot distinguish a local candidate from another build. The source checkout contains three files under `test/fixtures/production/`.

| File | What the check compares |
| --- | --- |
| `baseline.json` | The 14 package routes and their targets, Node engine, direct production dependencies, peer requirements and optional peer flags. It also pins the previous execution baseline, MMO layout manifest and the two files below. |
| `execution-api.json` | Runtime kinds for 21 execution exports, 67 named execution declarations including runtime exports, and transaction and proof error code declarations. |
| `journal-v1.json` | Seventeen synthetic rows written by the archived SDK. Sixteen cover every attempt state across v0 and v1. One reopens a proof write after a confirmed opening step. |

The declaration check resolves re-exports and hashes the TypeScript printer output for each original declaration with comments removed. New names can coexist with the frozen ones. A changed signature, even a compatible edit to an existing declaration, needs review. This comparison does not expand every imported type. Keep the consumer type checks and integration tests.

The [original byte checks](execution-compatibility.md) still run. The new check loads copies of the rows into memory, replays them through the public SDK and forces pruning there. It never opens an application database or updates the fixtures.

## Reproduce from the source checkout

Use the pinned dependencies and build the package first. The checker reads the built entry points.

```sh
pnpm build
pnpm check:production-baseline
pnpm exec vitest run test/client/production-contract.test.ts test/client/execution-contract.test.ts
pnpm exec tsc -p tsconfig.test.json
```

If a check fails, inspect the named file, export or row. Confirm the TypeScript version, LF checkout and build inputs. Review any proposed change against the archived contract. Keep old vectors and readers available when adding a version. There is no fixture update command.

These checks do not qualify a live wallet, a public endpoint or a private keeper deployment. The [MMO comparison](mmo-compatibility.md) used the application's own recovery code. See the [controlled comparisons](production-benchmarks.md) and the [workload tests](mmo-workloads.md).
