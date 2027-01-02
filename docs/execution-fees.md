# Execution spending limits

Set the budget before planning. The coordinator binds it to the operation and checks any stricter sponsor or session limits. Review the final simulation and payer for every packet. The example below uses illustrative lamport ceilings for a single direct claim.

## Set spending limits

```ts
import type { ExecutionPolicy, ProofCoordinatorOptions } from "@typehelm/cli/execution";

export const policy: ExecutionPolicy = {
  version: 1,
  maxTransactions: 1,
  maxAttempts: 2,
  maxPriorityFeeLamports: 1_000n,
  maxTotalFeeLamports: 12_000n,
  maxRentLamports: 0n,
  maxTipLamports: 0n,
};

export function withMarketFees(input: ProofCoordinatorOptions): ProofCoordinatorOptions {
  return { ...input, policy, adaptiveFees: { lookbackSlots: 40, minSamples: 5, percentile: 50 } };
}
```

The policy version identifies the spending rules. Select transaction v0 or v1 in the proof request. Include a base fee estimate for each eligible signer layout, including any staging transactions. A missing required quote blocks planning. Supply the sponsor's own caps for a sponsored request.

## Fixed or adaptive bids

Omit `adaptiveFees` for fixed pricing. For adaptive pricing remove explicit v0 micro-lamports per CU and v1 priority lamport bids first. The planner reserves space for the fee field before partitioning uploads. It samples the payer and writable accounts, checks sample age and reserves later packets' base fees. An unavailable or stale sample can stop preparation or signing. Refresh the operation and obtain fresh approval if the message changes.

The [transaction SDK](transaction-planning.md) encodes a v0 unit price and a v1 total priority fee differently. Compare the final lamport cost, signer count and full packet size. `sampleExecutionFee` exposes the market estimate for review.

## Read the budget

`coordinator.budget` separates confirmed network fees, reserved fees, tips, rent, refunds and outstanding rent. Base and priority fees count toward the network fee cap. Rent and tips have their own limits. A refund does not increase the approved network fee budget. A failed landing can still incur a fee. The coordinator counts a verified signature once and rebuilds prior charges when [resuming](execution-recovery.md).

For multi-step routes allow enough transactions, network fees and rent for the chosen session. Plan for cancellation separately. A sponsor can fund an account without gaining authority over the claim. Verify any rent return against the original funder's balance change.
