# Plan and approve a transaction

Start with the ordered Kit instructions from your generated client. Keep the same account roles and
fee payer throughout the review. A sponsor pays the network fee. The program still checks its own
authority and any other required signers.

## Measure the whole transaction

```ts
import { estimateTransactionSize } from "@typehelm/cli/transactions";

const batch = { feePayer: sponsor.address, instructions };
const v0 = estimateTransactionSize(batch);
const v1 = estimateTransactionSize({
  ...batch, version: 1, computeUnitLimit: 400_000, loadedAccountsDataSizeLimit: 8_000_000,
});
console.table([v0, v1]);
```

The two v1 limits above are example inputs for sizing. Use simulation to set the actual limits.
The estimate includes the envelope, signatures, static addresses, table lookups, instructions and
configuration. A negative `remainingBytes` gives the exact overrun. `fits` tests the selected byte
ceiling only. Invalid combinations and excess account counts can throw before measurement.

For v0 address compression, provide fresh instructions, `lookupTables` and a matching
`lookupSnapshot` with active keys in table order. When you already have a recent blockhash and
resource settings, `buildTransactionMessage(request, lifetime)` constructs a Kit message and rejects
an oversized transaction. Measure the final plan again if the payer, signer list or budget changes.

## Review a sponsored send

This example assumes two distinct local Kit signers and one qualified RPC. Pin the cluster's genesis
hash independently. Obtain `rpcEvidence` from your endpoint qualification as described in the
[v1 guide](transaction-v1.md). The same sequence works for planned v0 with a v0 request and evidence.

```ts
import {
  assertTransactionCapabilities, inspectTransactionCapabilities, prepareTransaction,
  signPreparedTransaction, submitAndConfirmTransaction,
} from "@typehelm/cli/transactions";

const policy = { version: 1 as const, expectedGenesisHash, rpcEvidence };
const capabilities = await inspectTransactionCapabilities(rpc, policy);
assertTransactionCapabilities(capabilities, "submit");
assertTransactionCapabilities(capabilities, "confirm");
const plan = await prepareTransaction(rpc, {
  version: 1, feePayer: sponsor.address, instructions,
  priorityFeeLamports: 500n, maxTransactionFeeLamports: 20_000n,
}, { ...policy, maxPriorityFeeLamports: 500n });

// Your application displays the exact message and requires both parties' approval.
await reviewAndApprove(plan);
const signed = await signPreparedTransaction(plan, [sponsor, authority]);
const receipt = await submitAndConfirmTransaction(plan, signed, policy);
```

`reviewAndApprove` is application code. Check the [approval boundaries](security-model.md#transaction-approval)
before collecting signatures. Keep the original plan in memory. Recreating it from JSON loses its binding to
the verified message and RPC. For external signers, supply `wallets` to the signing call.

## Interpret the quote

`estimateTransactionResources(rpc, request, lifetime, options)` simulates twice without signing.
The first pass measures consumption. The planner adds a default 10% compute margin within the cap.
The second pass checks the final message. For v1 the probe must report loaded account bytes.
`prepareTransaction` performs the same checks and can fetch the lifetime itself.

For offline arithmetic use `planTransactionFees`. v0 rounds the product of the CU limit and
micro-lamports per CU up to whole lamports. v1 takes the total priority fee in lamports.
A 400,000 CU limit at 1,250 micro-lamports per CU costs 500 lamports in priority fees.
Add the base fee for the signer set. The final simulation or `getFeeForMessage` supplies the
online quote. Without a quote the total may be `null`. A total cap requires a known fee.
Budget separately for rent, transfers and tips.

## Recover without submitting twice

Handle `TransactionCompatibilityError.code` and inspect `details` for the relevant limit or signature.
Transport errors and cancellation can also propagate.

| Result | Next action |
| --- | --- |
| `TRANSACTION_TOO_LARGE`, `INVALID_RESOURCE_CONFIG`, `INVALID_LOOKUP_TABLE` | Change the request and measure it again. Splitting a batch changes atomicity. |
| `CLUSTER_MISMATCH`, `CLUSTER_VERSION_UNSUPPORTED`, `RPC_VERSION_UNSUPPORTED`, `WALLET_VERSION_UNSUPPORTED` | Stop and check the cluster, endpoint and every signer. |
| `SIMULATION_FAILED`, `INVALID_SIMULATION_RESULT`, `FEE_UNAVAILABLE`, `FEE_CAP_EXCEEDED` | Inspect program logs, provider data and fee policy before preparing again. |
| `MESSAGE_CHANGED`, `INVALID_SIGNATURE`, `MISSING_REQUIRED_SIGNER` | Discard the signing attempt and verify the message and authority list. |
| `BLOCKHASH_EXPIRED` | Check any prior submission by signature. A replacement needs a fresh plan and approval. |
| `SUBMISSION_REJECTED`, `TRANSACTION_FAILED` | Inspect the rejection or the recorded on-chain error before deciding whether to retry. |
| `CONFIRMATION_UNKNOWN`, `ALREADY_SUBMITTED` | Call `confirmSubmittedTransaction(plan)` with the original plan. This polls without sending. |

The sender submits once with preflight and disables RPC retries. A lost reply can still mean the
transaction landed. Save the payer signature before sending if you need to reconcile after a restart.
Use [historical reads](transaction-v1.md#read-a-signed-transaction) and your program's state to resolve uncertainty.
