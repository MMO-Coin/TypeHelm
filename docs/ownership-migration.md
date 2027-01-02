# Stable ownership and authority migration

The P2.11 reference program keeps a position at the same address when its signing wallet changes. The owner record stores the original wallet, current authority, generation, immutable policy and any pending change. A successful migration increments the generation once. A failed transaction leaves the previous authority and balances intact.

This is a synthetic LiteSVM deployment. Its debit instruction changes a test counter. The test harness supplies trusted positions, claim records and market evidence. The program has no control over deployed MMO accounts.

## Choosing a policy

| Profile       | Who starts the change | When the destination can accept                                                                                    |
| ------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Standard      | Current authority     | Both wallets sign the same transaction before expiry.                                                              |
| Protected     | Enrolled guardian     | After the configured slot delay and before expiry. The current authority or guardian can cancel before activation. |
| Institutional | Current authority     | Five distinct members of a nine-member review group must approve. The delay starts on the fifth approval.          |

Protected accounts also support immediate rotation when the current authority, enrolled guardian and destination all sign together. An active request must first be cancelled or expire. Enrollment requires the original wallet's signature and, for protected accounts, the independent guardian's signature. A standard account has no lost-key recovery path.

The institutional policy uses the [5-of-9 approval threshold](authorization-approvals.md). Each reviewer signs a separate instruction. The ownership record holds the reviewers for this request. A later vote cannot restart the clock. The current authority can cancel. A reviewer or guardian cannot become the new signing wallet for the same policy.

The current authority retains its existing debit rights until migration succeeds. An outstanding request does not impose an emergency withdrawal hold. The fixture measures configurable delays in slots. Cancellation, dispute handling, recovery holds and review periods require a separate production decision.

## What stays fixed

The ownership PDA uses the program, the seed `ownership-v1` and the original wallet. Its policy binding covers the program, original wallet, guardian, expected genesis hash, profile, policy version, delay and ordered reviewer list. There is one enrollment per original wallet in a deployment. No instruction closes the record or edits its policy.

The position PDA uses `position-v1` and the ownership address. Rotation never writes the position. Tests compare the complete account bytes, including principal, shares, reward balance and age, pending refund, vesting, maturity, rent recipient and debit nonce. Ownership persists through inactivity. Only a time-limited request or evidence window expires.

Every debit, claim and immediate rotation checks the current signing authority, policy binding and generation. Delayed requests also advance a sequence that survives cancellation and expiry. Reviews, cancellations and acceptance bind to the ownership address, policy, generation, sequence, destination and expiry. Reusing an earlier destination does not revive approvals for it.

## Historical claims

The new `redeem_v1` and `redeem_compact_v1` instructions wrap the original F1 or F2 payload with a 32-byte policy binding and an eight-byte little-endian generation. The original wallet remains the authority in the leaf, even after several rotations. The current wallet signs the wrapper. The program derives the original claim PDA from the stored origin and verifies its evidence PDA, context, validity window and Merkle path.

Both encodings and every signing generation share the original claim record's consumption flag. If a claim lands first, rotation preserves its result. If rotation lands first, the old packet fails the generation check. The new authority can submit the still-unused entitlement after a fresh read. The tests cover both orders and both text and binary metadata.

This mapping assumes the program already owns the historical accounts. A different deployment needs an explicitly authorized mapping and a single consumption boundary. Copying a claim record between programs could let both copies pay out.

## Local client workflow

The internal modules under `src/authorization` build unsigned instructions. The public transaction and proof exports are unchanged.

1. Pin the program, genesis hash, original wallet and policy independently. Call `createOwnership(config)` and use `enroll()` once. Check the actual RPC genesis before using the configured binding.
2. Read the ownership account from a trusted RPC. Give `read()` the address, owning program, bytes, observed genesis and slot. Validate the expected generation before preparing a transaction.
3. Use `migrateAuthority` for immediate rotation. For a delayed change, call `requestMigration`, refresh the record after each confirmation and collect institutional votes with `reviewMigration` if required. Use `cancelMigration` or `activateMigration` against the latest request.
4. Simulate and approve each packet separately. After a timeout, reconcile the original signature and refresh the generation and sequence before retrying. Carry the generation into the [execution identity](execution-architecture.md).
5. Use `debitInstruction` with the position's next nonce. For `historicalClaimInstruction`, supply original-authority evidence from the same observation slot. Check the transaction size again after wrapping a proof.

Run the focused tests from a checkout with the SBF SDK and native LiteSVM dependencies installed.

```sh
NO_DNA=1 node node_modules/vitest/vitest.mjs run test/client/ownership-migration.test.ts test/integrations/ownership-migration.test.ts
```
