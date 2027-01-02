# Transaction landing and RPC recovery

Use the landing coordinator when wallet approval can take long enough for a recent blockhash to expire. It works with direct v0 and v1 transactions. Existing transaction, proof and bundle coordinators keep their current defaults and journal formats.

```ts
import {
  createLandingCoordinator,
  resumeLandingExecution,
  type HistoryRpc,
  type TransactionCoordinatorOptions,
  type ApproveTransaction,
} from "@typehelm/cli/execution"

export async function deliver(
  options: TransactionCoordinatorOptions,
  backup: HistoryRpc,
  approve: ApproveTransaction,
) {
  const policy = { observers: [backup], minRemainingBlocks: 12n }
  const run = await createLandingCoordinator(options, policy)
  const status = await run.execute(approve)
  return { status, executionId: run.executionId, budget: run.budget }
}

export async function recover(
  options: TransactionCoordinatorOptions,
  backup: HistoryRpc,
  id: Awaited<ReturnType<typeof deliver>>["executionId"],
) {
  return resumeLandingExecution(options, id, { observers: [backup], minRemainingBlocks: 12n })
}
```

Use a durable operation store. Save the execution ID before calling `execute` if the caller can stop during approval or delivery. Reopen with the original operation, authority, fee policy, route, observer configuration and execution ID. The store binds the landing policy separately from the business identity. The host must supply trusted endpoints on every restart.

## When the wallet needs another review

The coordinator checks the block height after simulation. The default review margin is 12 blocks. If the remaining lifetime is too short or simulation reports `BlockhashNotFound`, the coordinator fetches a new blockhash and repeats preparation once. A caller-supplied lifetime stays fixed. A repeated stale hash or an older RPC context stops preparation.

If the wallet waits past expiry, `execute` can call `approve` a second time. Display the entire new review and ask for consent again. A manual `submitExecution` instead reports `BLOCKHASH_EXPIRED`. Call `prepareExecution` again and collect a new approval. The previous review cannot authorize the new message. A refresh cannot increase the quoted network charge, priority fee, rent or tip.

Only a journaled attempt that has not crossed the send boundary can be replaced. The coordinator checks the stored revision before signing and delivery. An interrupted approval can be resumed with another review. After possible submission, recovery only reads the original signature. Expiry cannot rule out an earlier landing.

## Delivery and evidence

The default limit is two sends, including the first. The maximum is three, subject to the approved attempt cap. Each retry uses the original signed bytes and the original delivery channel. The SDK checks history and block height before resending. A processed signature stops rebroadcast. Protected delivery never falls back to public RPC.

Use up to four distinct read-only `observers`. The primary and observers check genesis, signature status and signed history. A verified receipt can cover a transport outage. Explicit `submission.witnesses` remain mandatory. Missing history keeps the operation pending. Conflicting clusters, slots, outcomes, fees or returned signatures cause a dispute. Never use a missing response as permission to create another payment.

## Reopen with the same providers

Before you create or resume a coordinator, call `bindHistoryProvider(witnessRpc, "archive-west")` from `@typehelm/cli/execution`. Pass the returned RPC in `submission.witnesses`. Give each witness and observer a different stable ID. Use the same mapping on every worker. Keep URLs and credentials out of the IDs. The host must authenticate the endpoint behind each ID.

The journal binds the sets of required witnesses and optional observers separately. You can reorder them. Changing a set or moving a provider between roles stops recovery. An unnamed provider works only while you reuse that RPC object in the same process. A new instance needs a stable ID registered before the original execution.

Older generic journals did not record witness requirements. Identify those operations from the original deployment configuration and reconcile them with the original providers before upgrading. Never drop a witness to reopen an old journal. Operations that used only the primary RPC keep their existing journal format.

By default the coordinator polls at 400 ms intervals with three extra observations. Set `observationRetries` between 0 and 20 and `pollIntervalMs` between 1 and 10,000. The submission timeout bounds each RPC attempt. Call `reconcileExecution()` later if confirmation is still pending. Completion requires the approved packet, its fees and the application's `verifyEffects` check.

## MMO qualification

Run `pnpm qualify:transaction-landing` after building. The offline tests cover delayed signing, expiry, lost acknowledgements, repeated sends, missing history, inconsistent providers and fee limits. The MMO fee example uses the median of at least five distinct usable observations within 40 slots, including valid zero bids. The example uses 10% compute headroom. Read `budget.networkFeeLamports` and `budget.tipLamports` separately. The coordinator never raises a bid automatically.

For a disposable local validator with v1 active, run `pnpm qualify:transaction-landing --validator`. Add `--allow-v0-only` for a v0 run. The script funds a temporary account at genesis, submits a transfer on loopback, drops the reply and hides history until the actual blockhash expires. It then reopens the original operation and checks the signature, recipient balance, fee and send count. This reproduces the confirmation gap seen in the [P3 comparison](production-benchmarks.md). The original interrupted runs did not establish why confirmation was delayed.
