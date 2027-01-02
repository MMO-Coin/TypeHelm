# Review and sign a transaction with a wallet

Use `executeWalletTransaction` from `@typehelm/cli/execution/wallet`. It wraps the [single-transaction coordinator](production-execution.md) and keeps your application's existing wallet connection.

## Choose a route

Call `selectWalletVersion` from `@typehelm/cli/execution/wallet` before building the request. Supply one requirement per wallet with its feature map, `operation: "signTransaction"` and any independently verified partial-signing support. Count every signer, including a local payer.

| Wallet evidence | Decision |
| --- | --- |
| Only numeric version 0 | Use v0. An explicit request for v1 fails unless the application allows fallback. |
| Numeric version 1 | An explicit v1 request is eligible if every wallet can sign it. Check the cluster and RPC separately. |
| Missing version list or unverified partial signing | Stop and verify support. |
| Only a signing and sending method | Stop. The coordinator controls delivery. |

The default is v0. To permit fallback, pass `{ version: 1, allowV0Fallback: true, signerCount }`. If the result is 0, construct a v0 request with its own fee settings, size checks and RPC evidence. The adapter never converts an existing request or reuses a previous approval.

## Connect the selected accounts

For each `ExecutionWallet`, pin the expected signer address. Implement `current()` to return the selected Wallet Standard account, the provider's feature map, the active chain and its trusted genesis hash. Return `null` on disconnect. Use the original account and a stable signing feature. Include `maxWireBytes` when a wallet has a smaller packet limit.

Wire `subscribe(invalidate)` to changes in the account, provider, features and active network, including application network changes outside the wallet. Call `invalidate` immediately on any change or disconnect, even if the user switches back. Return a function that removes those listeners. The adapter checks the current connection around each prompt. Only the subscription can report a switch that the user reverses between checks.

A sponsor can pay while a different authority approves the transfer. Set `partialSigning: true` only after verifying that the wallet can sign its own slot in isolation. Supply the other wallets or trusted local Kit keypair signers through `coSigners`. Each wallet sees an unsigned copy. Every signature must verify against the same reviewed message before the coordinator can send it.

## Show the review

For example, a local transfer can use the following call once the application has built its coordinator options and connected the signer.

```ts
const amount = { mint: null, amount: 12_345n }
const result = await executeWalletTransaction(options, {
  chain: "solana:localnet",
  wallets: [connectedWallet],
  effects: {
    tokenAmounts: [amount],
    expectedBalanceChanges: [{ ...amount, account: options.operation.beneficiary }],
    minimumOutput: amount,
  },
  approve: (review, signal) => showTransferReview(review, signal),
})
```

The application supplies the expected effects from a trusted order or quote. Use raw integer token units, or lamports with a null mint. Balance deltas can be negative. Use a null minimum output when the operation has no minimum. Check these expectations against the instructions and enforce the minimum in the program. Simulation alone cannot establish the economic outcome. Keep the coordinator's independent `verifyEffects` check.

After simulation, show the chain, genesis hash, version, fee payer, authority, required signers, beneficiary, delivery route, programs, effective account privileges and expected effects. The review includes the exact message, blockhash and last valid block height under `transaction`. The network fee includes the priority fee. Display tips and rent separately. The `remaining` fields show policy headroom after this quote.

## Handle interruption

Save the execution ID from the review. Return true only for an explicit approval. Close the review when its signal aborts. A decline, changed message, wrong signature or interrupted signing stops submission. A wallet popup may still return later. The adapter discards that result.

To resume, pass the original execution ID as the third argument with the original transaction options and a current connection. An unsent attempt requires fresh simulation and approval. If the ID was lost, inspect the operation journal with `lookup()`. After a possible send, reconcile the original signature. Disconnecting cannot recall a packet. The coordinator can also reconcile without opening a wallet through `resumeTransactionExecution`.

Run `pnpm test:execution-wallet` with the native LiteSVM dependency installed. The tests use simulated Wallet Standard providers and local signature verification. They qualify the adapter behavior only. A specific wallet release still needs separate testing on each intended network.
