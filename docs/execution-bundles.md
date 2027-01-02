# Protected transaction bundles

Use a bundle when a business operation needs several transactions to land together in a specific order. Put every instruction that must share a transaction in one group. The coordinator prepares one v0 or v1 packet per group and accepts one to five groups. If a group exceeds the packet limit, preparation fails. The coordinator never splits a group or sends a member separately.

## Prepare and review

Import the Node coordinator from `@typehelm/cli/execution/node`. All workers must share a durable reservation store, such as the one returned by `openSqliteLeaseStore`. Include any extra business operations that the bundle could settle in `related`. The first group's operation owns the journal. Reuse the same ordered inputs and relay channel on restart.

```ts
import {
  executeProtectedBundle,
  recoverProtectedBundle,
  type ApproveBundle,
  type ProtectedBundleOptions,
} from "@typehelm/cli/execution/node"

export async function start(options: ProtectedBundleOptions, approve: ApproveBundle) {
  return executeProtectedBundle(options, approve)
}

export async function resume(options: ProtectedBundleOptions) {
  return recoverProtectedBundle(options)
}
```

Supply RPC capability evidence for each member. Use a trusted RPC endpoint because preparation sends unsigned messages for simulation. Each packet must pass its own simulation. If a later member requires state created by an earlier one, the simulation environment must support that dependency.

Implement `simulateBundle` by executing the ordered messages on the same disposable bank. Check the combined spend, program effects and custody constraints. Return `"verified"` only if the entire sequence passes. For example, two withdrawals can each pass against the starting balance and still overdraw the account together. A mismatch or unknown result stops execution before approval.

Show the user all members, their order, authorities, recipients, lookup tables, fees and relay channel in one review. Return one signer array per member in order. Throw to cancel. The coordinator checks message integrity again and validates the route and lifetime of every signed packet before handoff.

The total cost cap covers quoted network fees, declared rent and the optional tip. Network fees already include priority fees. Separate limits apply to aggregate priority fees, rent, tips and transaction count. The host must check transferred principal and token amounts in simulation and final effects.

For a Jito tip, set `tip` and include the matching System Program transfer from the last fee payer as the last application instruction. Use a static recipient from `JITO_TIP_ACCOUNTS` and at least 1,000 lamports. The SDK never inserts a transfer.

## Delivery and recovery

Implement `AtomicBundleRelay` from `@typehelm/cli/execution` only for a provider that guarantees ordered, all-or-nothing execution in one slot. The host supplies credentials and the provider adapter. Setting `atomic: true` declares that guarantee. The SDK cannot enforce the provider's behavior. Keep signed packets private.

The relay receives one ordered array of signed packets. Its lookup must work from the bundle query even if the acknowledgement was lost. Echo the channel, bundle ID, primary operation ID and ordered signatures in receipts. Keep the provider receipt ID stable and include the slot for a landed result.

Before sending, the coordinator durably records signatures, message digests, blockhashes and fee evidence. It stores no signed packets or keys. A crash after that write can leave an unsent bundle pending. Both entry points reconcile an existing record without signing or sending again, even when the policy allows several attempts. Recovery without a record raises `RECOVERY_REQUIRED`. Investigate unresolved delivery with the provider before authorizing any replacement.

- `pending` means evidence is incomplete. Even a duplicate acknowledgement or a rejection alone cannot settle the operation. Retry recovery when more history is available.
- `disputed` means evidence conflicts. Stop and investigate the relay, transaction history and business effects.
- `completed` requires a landed receipt and matching successful finalized transactions in one slot. The finalized block must list their signatures consecutively in the approved order. The SDK checks message bytes, lookup addresses and fees. Your `verifyEffects` callback must confirm the combined economic outcome, including recipients, custody, rent and any tip. Return `"unknown"` for insufficient evidence and `"mismatch"` for a contradiction.

The local tests use a controlled relay and LiteSVM. They do not certify a live provider.
