# Historical execution evidence

Use `createExecutionEvidence` from `@typehelm/cli/execution` when the transaction coordinator needs finalized history before it can settle an operation. The adapter reads the existing operation journal. It cannot sign, send, grant a permit or write a credit. Applications that already supply a custom `verifyEffects` can keep it.

## Attach a verifier

Pass the same trusted operation, store, payer, authority, authority generation, ordered instructions and spending policy that the coordinator will use. Persist the evidence policy with your application record so every recovery worker uses the same manifest, expected changes and minimum level.

```ts
const evidence = await createExecutionEvidence(options, {
  manifestRef,
  changes: [{ address: recipient, before: 10n, after: 14n }],
  minimum: "E5",
}, readers)

const coordinator = await createTransactionCoordinator({
  ...options,
  verifyEffects: evidence.verifyEffects,
})
```

Use `evidence.inspect(signal)` for a read-only check after submission. The result contains the business operation ID, evidence level, coverage and status. Every call checks current evidence. A later conflict can change a previous result. Use the operation ID as the unique key if your application records a credit.

| Level | What the adapter established |
| --- | --- |
| E0 | At most a lookup hint. A CSV or JSONL export cannot replace a local binding. |
| E1 | The operation journal matches the execution identity. |
| E2 | The finalized RPC returned a signed transaction. The scope and inclusion checks may still fail. |
| E3 | History verified the transaction and outcome. A failed transaction stops here. |
| E4 | The manifest window is complete and the expected application effects match. |
| E5 | E4 also has independent agreement on inclusion and execution under the history policy. |

Always read `status` alongside the level. Only `verified` satisfies the selected policy. Missing evidence, an unavailable reader or a timeout leaves the coordinator pending. A contradiction leads to a dispute. The coordinator handles failed transactions separately and skips the success check. E5 is the default. An application that accepts E4 must explicitly select it and configure the history policy accordingly. Levels describe evidence and confer no spending authority.

## Connect the readers

The host supplies three read-only interfaces from `@typehelm/cli/execution`. The CLI has no runtime dependency on the history package or the observer.

1. Supply a trusted `rpc` with genesis, finalized transaction and block signature lookups. The adapter verifies the signed packet, message digest, blockhash, ordered application instructions, resolved account privileges, network fee and position in the block.
2. Implement `verifyRecord(record, signal)` against an authenticated manifest. In the [History SDK](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md), configure trusted readers or a provider set and put related endpoints in the same group. Call `markRetrieved` on the exact record, then `verifyHistoricalRecord` with the tracker's policy, observations and indexed position. Return the original verification, the position from `applyVerificationResult` and the summary from `getCoverageSummary`. Check the entire expected window. Never build the expected count from retrieved rows or accept a verdict from an import. Return null for unavailable evidence. A single record can have unknown coverage even when the separate tracker has established completeness.
3. Implement `readEffects(query, signal)` using trusted instruction-time state or application replay. Return the observed operation ID, signature, slot, block hash, transaction index, beneficiary, authority, generation and account changes. Check the application-specific order, nonce and event semantics before attributing an effect to the operation. For each expected writable account, compare the same units or canonical lowercase 32-byte state digests before and after execution. An empty result leaves the operation pending. Identical observations describe one effect. Any conflicting observation disputes it.

The application authenticates effect snapshots separately. Independent transaction readers cannot establish arbitrary account state. Keep credentials, packets and raw responses out of reports. Honor cancellation and set `timeoutMs` for slow archives. The coordinator's own timeout still applies.

## Reconstruct a proof

For a recognized claim, provide `policy.proof` with the route and the absolute top-level instruction index, including any preceding compute budget instructions. This adapter checks one claim per operation. Direct F1, compact F2 and checkpoint claims need an authenticated `ProofArchive` for that signature, instruction and slot. A temporary or incremental finish needs the original session anchor, ordered positions and instruction-time archives. The session reader verifies each segment independently, including the finish. Missing writes or unavailable snapshots keep the operation unresolved. A different root, authority or session disputes it.

Run `pnpm test:execution-history` for signed v0 and v1 fixtures, the local History SDK, coverage checks and proof reconstruction. The tests use local RPC fixtures and application snapshots. Production providers, manifest authentication and application replay need separate qualification.
