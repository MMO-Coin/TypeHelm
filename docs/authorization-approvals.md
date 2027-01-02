# Separately recorded approvals

A member can approve a proposal in one transaction and another member can approve it later. Once the threshold and delay are satisfied, any relayer can pay for the final transaction. That transaction carries the operation and uses the votes already recorded by the program.

P2.10 tests this flow with a synthetic TypeHelm program in LiteSVM. A credit changes a counter on the policy account. A pause sets a flag on the council policy. The fixture has no authority over MMO funds, upgrades or live markets.

| Profile           | Members | Votes needed | Permitted action                               |
| ----------------- | ------: | -----------: | ---------------------------------------------- |
| Development       |       5 |            3 | Credit a positive amount                       |
| Governance target |       9 |            5 | Credit a positive amount after a nonzero delay |
| Security council  |       3 |            2 | Pause with zero amount                         |

## How a proposal works

1. The administrator creates an immutable policy with distinct members. The policy address binds the program, administrator, expected genesis hash, profile, version, authority generation, threshold, delay and ordered member list.
2. A member proposes an operation. A proposal address belongs to one policy and nonce. Opening the proposal records zero votes.
3. Each approving member reviews the operation and signs an approval for its digest. A funder can pay rent. The program creates a unique receipt for the proposal and member, then increments the vote count in the same transaction. A payer gets a vote only by explicitly approving as a listed member.
4. The vote that reaches the threshold starts the slot delay. Later approvals preserve the original deadline. Execution is allowed at the first eligible slot and stops at the expiry slot. If the delay would reach or exceed expiry, the program rejects the vote.
5. Execution checks the live policy, proposal, account privileges, operation, threshold and slot. It records consumption and applies the effect atomically. Competing transactions write the same proposal. After one succeeds, any later attempt fails.

An administrator can revoke a policy permanently. Revocation blocks new proposals, votes and execution, including proposals that already reached their threshold. Creating a different policy leaves earlier policies untouched. The fixture retains proposal and receipt accounts to prevent reuse. Its rent stays tied up.

## What members approve

The proposal digest uses SHA-256 over the UTF-8 domain `typehelm:execute:v1`, the program address, the policy and proposal addresses, the fixed role string `wwr` and the 57-byte operation payload. Addresses use their 32-byte representation. The two PDAs must be writable and unsigned. The beneficiary must be read-only and unsigned. A relayer must use a separate fee payer from the beneficiary. The program rejects extra execution accounts.

The payload contains the nonce and exclusive expiry as little-endian u64 values, a one-byte action, the beneficiary address and a little-endian u64 amount. Credit uses action 0 and pause uses action 1. Changing the beneficiary, amount or expiry requires fresh approvals and a new nonce if a proposal already exists. The policy address binds the network and policy parameters through the hash of the full policy configuration.

## Using the internal client

Use `createApprovalPlan(policy, operation)` from `src/authorization/approvals.ts`. The plan supplies fresh instructions for `createPolicy()`, `propose(member, funder)`, `approve(member, funder)`, `execute()` and `revokePolicy()`. It also exposes the addresses and digest for review. The client signs nothing. Use the existing transaction workflow to simulate, review fees and rent, collect signatures, submit and reconcile each transaction separately. The approval digest stays stable across blockhash changes. Each transaction still requires its own message approval.

Pin the program and policy independently and verify the RPC genesis hash. The fixture commits to the configured genesis hash and relies on the client to check the actual cluster. Read the policy, proposal and all existing receipt PDAs at a consistent slot. Pass the authenticated snapshot to `plan.inspect(snapshot)`. Missing, duplicate or inconsistent receipt data fails validation. A valid snapshot reports `pending`, `timelocked`, `ready`, `consumed`, `expired` or `revoked`. A local status cannot authorize execution. After a timeout, reconcile the original signature and read the proposal before trying again.

## Local qualification

For the 5-of-9 fixture with a separate sponsor, the exact transaction size estimator reported these wire sizes in bytes. Each packet contained one application instruction, with a 500,000 compute unit limit, an 8,000,000-byte loaded account data limit and no lookup tables.

| Step          | Signatures |  v0 |  v1 |
| ------------- | ---------: | --: | --: |
| Create policy |          2 | 748 | 710 |
| Propose       |          2 | 481 | 444 |
| Approve once  |          2 | 489 | 452 |
| Execute       |          1 | 383 | 346 |

Reaching the threshold takes five approvals. Each approval costs a transaction fee and funds a new receipt. The execution packet stays the same size as more members vote.

From the source checkout with Node, workspace dependencies and the SBF toolchain installed, run

```sh
NO_DNA=1 node node_modules/vitest/vitest.mjs run test/client/authorization-approvals.test.ts test/integrations/authorization-approvals.test.ts
```

The tests use v0 and v1 packets with local Ed25519 signers. Production governance needs a separate review of the trust anchor, signer independence, review periods, revocation authority, account retention and the actual operation being authorized. The test delays are measured in slots and do not implement calendar-based governance periods. No production deployment or post-quantum transaction is part of this qualification.
