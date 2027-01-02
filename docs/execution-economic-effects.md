# Economic settlement and proof claims

A successful transaction can leave the wrong account credited. To settle a request, compare the signed transaction with the amounts, recipients and state changes the application approved before signing.

## Pin the approved effects

Import `createEconomicVerifier` from `@typehelm/cli/execution` and pass its result as the transaction coordinator's `verifyEffects`. Supply the authenticated business operation, network fee in lamports, balance targets and state fields. A target includes the starting amount and the expected signed change in base units.

```ts
const verifyEffects = createEconomicVerifier({
  operation,
  feeLamports,
  balances: [
    { address: escrow, token: null, before: escrowBefore, delta: -amount },
    { address: recipient, token: null, before: recipientBefore, delta: amount },
  ],
  fields: [{ address: order, program, field: "remaining", before: amount, after: 0n }],
}, readRefund);
```

The reader returns a transaction-scoped observation with the operation, signature, slot, before and after snapshots, and actual fields. Read authenticated account versions at the instruction boundary. Preserve the original before image for recovery. A later bank balance may include unrelated transfers. A missing observation returns `null`. A conflicting business receipt returns `"mismatch"`. Only a full match can complete the operation. Unavailable evidence stays pending and contradictory evidence becomes disputed.

A native balance uses `token: null`. The verifier subtracts the network fee once from the fee payer's native target. List both native accounts for each rent movement, with positive lamports for funding and negative for release. Token observations include mint, token program, authority and decimals on both sides. Quote net token movement and include withheld fees separately for Token-2022. The verifier also checks transaction balance metadata when present.

The plan determines which accounts and fields must be covered. Include every relevant debit, credit and custody account. The reader authenticates the snapshots and their account layout. A standalone balance check cannot establish the origin of an application receipt.

## MMO application checks

The local desk compares wallet and pool balances, token vault movements and the actual fee or LP share change. Match refunds use the original order, market, nonce, owner and asset. The keeper captures a refund snapshot before approval. Its resolver restores the original snapshot and the current bank when resuming work. A legacy receipt with unknown funded principal cannot authorize automatic settlement.

```text
funded = matched + redeemed + refunded + remaining
```

Sponsor funding stays separate. A rebate pays the owner up to the charged fee and returns the unused amount to the sponsor. The application can use `entitlementVerifier` with its authenticated terms and transaction reader for claims, rebate splits, graduation, treasury sales, Match batches and route hops. The route reader must account for every intermediate transfer and the final custody balance.

## Proof claims

For `proof-claim`, use `createEconomicEvidence` with a proof archive or session history and an economic plan. The operation scope is the base58 encoding of the authenticated 32-byte market tag. The subject is the claim record PDA, the beneficiary is the claimant and the nonce is the checkpoint sequence. The verifier requires independent finalized evidence, a matching instruction and a fresh `claimed` transition from zero to one on the program-owned record. Include any additional payout in the balance targets.

Direct F1 and F2 claims require their instruction-time context. A shared checkpoint also requires the referenced cache snapshot. Temporary and incremental sessions require the signed segments in block order, their authenticated snapshots and the final claim effect. Missing context prevents completion. Historical reconstruction uses the existing proof formats.

Run `pnpm test:execution-economic` after building the SDK. The tests exercise delayed observations, disagreement, exact fees, rent, token identity, duplicate claims and all five proof paths.
