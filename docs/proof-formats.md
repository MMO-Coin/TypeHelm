# Canonical proof formats

Import the helpers below from [`@typehelm/cli/proofs`](proof-architecture.md).
See [route selection](proof-planning.md) and [checkpoint reuse](proof-checkpoints.md) for the execution flow.

The frozen F1 program accepts only complete proofs with UTF-8 metadata. A separate
[test verifier](#on-chain-test-verifier) executes F1 and F2 with UTF-8 or binary metadata.
The MMO Liquidity production ABI remains open. Proof format and transaction version are independent choices.
The same F1 payload can travel in a v0 or v1 transaction when the whole transaction fits.

## F1 payload

Offsets start at the first proof byte. Both lengths are unsigned little-endian Borsh
`u32` values. `M` counts metadata bytes and `H` counts sibling hashes.

| Offset | Bytes | Field | Rule |
| ---: | ---: | --- | --- |
| 0 | 32 | Network | Exact network tag from the claim record |
| 32 | 32 | Market | Exact market tag from the claim record |
| 64 | 32 | Checkpoint | Exact checkpoint tag from the claim record |
| 96 | 4 | M | 32 through 4,096 inclusive |
| 100 | M | Metadata | Valid UTF-8 by default, or the explicit binary test profile |
| 100 + M | 4 | H | 1 through 64 inclusive, equal to the record depth |
| 104 + M | 32 × H | Siblings | Bottom-up path, each hash exactly 32 bytes |

The payload occupies `104 + M + 32 × H` bytes. The claim instruction prepends the eight
bytes `3e c6 d6 c1 d5 9f 6c d2`. Its data occupies `112 + M + 32 × H` bytes. There is no
additional format tag, alignment padding or signature inside the proof.

Check that each length field is available before reading it. Check the declared bounds
before allocating or slicing. In the default profile reject invalid UTF-8. Both profiles
reject truncation, surplus bytes and any mismatch between the declared sizes and the
available payload. Preserve the metadata bytes
without Unicode normalization, a terminator or replacement characters. The
`getF1Layout` helper checks numeric bounds and, when supplied, the exact payload length.
The program checks the instruction bytes and authorization separately.

| Case | M | H | Proof bytes | Instruction data bytes |
| --- | ---: | ---: | ---: | ---: |
| Minimum | 32 | 1 | 168 | 176 |
| Standard | 32 | 23 | 872 | 880 |
| Maximum | 4,096 | 64 | 6,248 | 6,256 |

The maximum is a structural bound. That payload alone exceeds both supported transaction
limits. Use the [transaction planner](transaction-planning.md) to measure the final packet.

## Authentication and replay

The [F1 program](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/proof-f1.ts)
requires a signing authority and a writable, program-owned `ClaimRecord` PDA. Its seeds are the
ASCII bytes of `f1` and the authority's 32-byte address. The harness supplies the trusted
record before execution. The program checks the PDA, account owner, recorded authority,
unclaimed flag, all three context tags, tree version 1 and exact depth. A separate payer
has no claim authority merely by paying the fee.

For this profile, concatenate the following bytes in order.

1. The seven ASCII bytes of `F1-test`.
2. The single tree version byte `01`.
3. The authority's 32 raw address bytes.
4. The network, market and checkpoint tags in payload order.
5. The original metadata bytes.

Hash the concatenation with Keccak-256, then hash that 32-byte result again with Keccak-256.
The discriminator, length fields and siblings are outside the leaf preimage. Starting with
the leaf, compare the current node to the next sibling lexicographically as unsigned bytes.
Concatenate the smaller hash first and hash the pair once with Keccak-256. Repeat for every
sibling in order. Require equality with the record's trusted root before setting `claimed`.
A second use of the record fails. A failed transaction rolls back all claim writes.

Sorted pairs establish membership without proving a left or right position. This fixture
uses one record per authority. A production protocol with multiple entitlements per authority
must define their identity, replay scope and root publication rules.

## Reproduce the standard vector

The [F1 vectors](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/proof-f1.json)
use SHA-256 to generate deterministic input bytes. The network, market and checkpoint tags
are the digests of `F1-test:network`, `F1-test:market` and `F1-test:checkpoint`. Sibling
`i` is the digest of `F1-test:sibling:` followed by its zero-based decimal index with no
leading zeros. Metadata repeats byte `6d`. All label strings use ASCII.

For the standard vector, the sibling count starts at offset 132 and the siblings start at
136. The SHA-256 digest of the 872-byte payload is
`ac7b377f336c5444f151510055d25266f70b1a10144a6725a514e5b601c6f705`.
For an authority represented by 32 bytes of value `01`, the resulting Keccak Merkle root is
`c7b5eb2e9fd71e340264168482b558f81512fda7f2d61879be69cfdbdc75e935`.
Changing the authority changes the leaf even when every proof byte stays the same.

## Transaction compatibility

The [v0 vectors](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/v0.json)
remain the default client baseline at 221, 317 and 436 bytes. The
[v1 vectors](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/v1.json)
use Kit 8.5.0, the same fixed blockhash, 400,000 compute units and an 8,000,000-byte loaded
account limit. Each v1 unsigned wire consists of the decoded `messageBase64` followed by
64 zero bytes per signer in header order. The first signer is the payer.

| Vector | Signers | Wire bytes | What the vector covers |
| --- | ---: | ---: | --- |
| `ownerPays` | 1 | 232 | Counter increment by five, priority fee omitted |
| `zeroBid` | 1 | 240 | Same increment with an explicit zero priority fee |
| `sponsored` | 2 | 328 | Separate payer and read-only counter authority |
| `batch` | 2 | 420 | Initialize then increment, extra read-only account, 500-lamport priority fee and 65,536-byte heap |
| `f1` | 1 | 1,294 | Standard proof with eight instruction accounts |
| `f1FiveSigners` | 5 | 1,814 | Standard proof with sixteen instruction accounts |
| `atLimit` | 1 | 4,096 | Eight accounts, 23 siblings and 2,834 metadata bytes |

The counter messages use the v0 application instructions. The v1 batch sets its resources
in the message and omits the v0 budget instruction. F1 sizing uses program address bytes
filled with decimal 100. Account number `i` uses 32 copies of byte `i`, starting at one.
The first account pays and signs, the second is writable, and the remaining accounts are
read-only. In the five-signer case, accounts three through six also sign. These synthetic
addresses exercise serialization. Native execution uses a derived PDA and fresh signers.

The tests compare the independently compiled Kit bytes, TypeHelm builder, estimator and
decoder against the frozen data. They also capture the final generated counter simulation.
The boundary case rejects one extra byte before signing. Run the checks from the repository root.

```sh
pnpm exec vitest run test/client/transaction- test/client/proof- --maxWorkers=2
```

For native execution follow the [regression instructions](transaction-architecture.md#running-the-checks).
Investigate any changed byte against the previous vector before updating a fixture.
Keep the original version and inputs available for compatibility review.

## F2 compact test profile

F2 replaces the three F1 tags with a 20-byte lookup key. All integers use little-endian
encoding. The two lengths, metadata and ordered sibling hashes stay byte-for-byte
identical to the F1 suffix starting at offset 96.

| Offset | Bytes | Field | Rule |
| ---: | ---: | --- | --- |
| 0 | 8 | Market ID | Unsigned `u64`, represented as a JavaScript `bigint` |
| 8 | 8 | Checkpoint sequence | Unsigned `u64`, represented as a JavaScript `bigint` |
| 16 | 4 | Policy version | Unsigned `u32` |
| 20 | 4 | M | Unsigned `u32`, 32 through 4,096 |
| 24 | M | Metadata | Same bytes as F1 |
| 24 + M | 4 | H | Unsigned `u32`, 1 through 64 |
| 28 + M | 32 × H | Siblings | Same bottom-up path as F1 |

`estimateProofSize("F2", M, H)` returns `28 + M + 32 × H` bytes, from 92 to 6,172.
The [F2 vectors](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/proof-f2.json)
use the header `0102030405060708090a0b0c0d0e0f1011121314` in hex. With 32 metadata bytes
and 23 siblings the 796-byte payload has SHA-256 digest
`71c010a03467bde65ffcdd48c02fa7997e880d6eeae3d5eb7902fda53e6ab42a`.
Neither format carries a format tag. Pass the expected format to `decodeProof` explicitly.
Never retry a failed parse under another format.

### Reconstructing market evidence

The caller authenticates the source account and supplies all matching records for one
lookup. Pin the program, record address, network, market ID, checkpoint sequence, policy
version, tree ID and root independently of the payload. The adapter must establish the
mapping to the full market and checkpoint tags. A record supplied by the proof sender
cannot establish that mapping on its own.

`resolveProofContext` requires exactly one finalized market evidence record. It checks
the account owner and address, all pinned values, 32-byte tags, tree version 1 and exact
path depth. The test profile accepts slots in `[validFromSlot, validUntilSlot)`. This
window applies to the evidence snapshot. It does not expire an LP's accrued fees.
An LP position's fee index and a transaction history entry cannot supply this record.

`compactProof` compares all three F1 tags with the record before removing them.
`reconstructCompleteProof` checks the F2 lookup key and restores the tags from that
record. Encoding the result must reproduce the original F1 bytes. A modified sibling
will survive this conversion. The codec provides no membership check or claim authority.
The separate test verifier checks membership against a preloaded root and consumes
the same claim record for either representation.

### Wire cost

Kit serialized the standard proof with one signer, eight instruction accounts and an
eight-byte placeholder discriminator. The v0 case uses no lookup table or compute budget
instruction. The v1 case uses the resource limits above. Each additional read-only
account below adds one new 32-byte address and one instruction index.

| Extra F2 accounts | v0 bytes | v1 bytes | Saving against eight-account F1 |
| ---: | ---: | ---: | ---: |
| 0 | 1,208 | 1,218 | 76 bytes |
| 1 | 1,241 | 1,251 | 43 bytes |
| 2 | 1,274 | 1,284 | 10 bytes |
| 3 | 1,307 | 1,317 | 23 bytes larger |

The first v0 case has 24 bytes left under the 1,232-byte limit. Even one new account
exceeds that limit. Measure the actual instructions and accounts before choosing a
transaction version. The integration tests also execute the first row with real
instruction discriminators in LiteSVM. The remaining rows measure serialization only.

## Binary observation metadata

The SDK defaults to `utf8`. Pass `"binary-v1"` explicitly to both proof codecs,
`compactProof` and `reconstructCompleteProof` for the binary test profile. The profile
is independent of the F1 or F2 envelope and the transaction version. The leading byte
`ff` makes binary records invalid UTF-8. A decoder never switches profiles on failure.

The observation fields below are synthetic. All multi-byte integers use little-endian
order. Use JavaScript `bigint` for each unsigned 64-bit value.

| Offset | Bytes | Field | Required value |
| ---: | ---: | --- | --- |
| 0 | 1 | Marker | `ff` |
| 1 | 1 | Schema version | `01` |
| 2 | 2 | Reserved | `00 00` |
| 4 | 4 | Payload length P | Unsigned `u32`, 0 through 4,064 |
| 8 | 8 | Source ID | Unsigned `u64` |
| 16 | 8 | Observation sequence | Unsigned `u64` |
| 24 | 8 | Observed slot | Unsigned `u64` |
| 32 | P | Payload | Exactly P opaque bytes |

`encodeBinaryMetadata` returns the bytes for the metadata field alone. The envelope
still writes its own length M, which must equal 32 + P. `decodeBinaryMetadata` rejects
unknown versions, nonzero reserved bits and any length mismatch. The payload has no
text encoding, padding or terminator. An empty payload keeps the standard 23-sibling
proof at 872 bytes for F1 and 796 for F2.

### Hash inputs

The proof SDK uses Keccak-256 from `@noble/hashes`. Install this optional peer
when importing the proof entry point. `hashF1Leaf` reproduces the original UTF-8
claim leaf described above. The binary profile uses two separate ASCII labels.
Concatenate the listed bytes directly, without string lengths or separators.

1. `hashBinaryMetadata` hashes `TypeHelm-test:metadata:v1` followed by all M canonical
   metadata bytes, including the marker, version, reserved bytes and payload length.
2. `hashBinaryProofLeaf` hashes the following fields in order, then hashes the resulting
   32-byte digest a second time.

| Order | Field | Bytes |
| ---: | --- | ---: |
| 1 | ASCII `TypeHelm-test:market-evidence:v1` | 32 |
| 2 | Tree version `01` | 1 |
| 3 | Program address, then authority address, both raw | 64 |
| 4 | Network, market and checkpoint tags in F1 order | 96 |
| 5 | Tree ID | 32 |
| 6 | Market ID, checkpoint sequence and policy version in F2 header order | 20 |
| 7 | Metadata digest from step 1 | 32 |

Use the same independently pinned scope for both formats. Reconstruct F2 first.
The fee payer, outer lengths, sibling hashes and root stay outside the leaf.
`computeProofRoot` folds 1 through 64 siblings using the F1 sorted-pair rule.
It returns a candidate root. The caller still needs a trusted root and an authorization
policy. Only the new test verifier has binary instructions.

The [binary vectors](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/proof-metadata.json)
use the standard tags, path and F2 selectors above. The program, authority and tree ID
each repeat one byte 32 times, respectively decimal 100, 1 and 7. For the empty payload
the metadata hex is `ff01000000000000010203040506070820304050607080901032547698badcfe`.
The second payload is `00ff80fe4100` in hex. Its two zero bytes are significant.

## On-chain test verifier

The [F2 program](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/proof-f2.ts)
uses one claim per authority. Its four instructions share the same three required
accounts in this order.

| Account | Access | Binding |
| --- | --- | --- |
| Authority | Signer | Must match the recorded beneficiary even when another account pays |
| ClaimRecord | Writable | Program-owned PDA derived from `f1` and the authority address |
| MarketEvidence | Read-only | Program-owned PDA derived from `market-evidence` and the claim record address |

The [LiteSVM harness](https://github.com/MMO-Coin/TypeHelm/blob/main/test/integrations/proof-f2.test.ts)
preloads both PDAs. The account type and PDA seeds identify the evidence domain.
The verifier accepts only finalized evidence (status 1) in the half-open slot window
above. Both records must name the same root. The claim record supplies the full tags,
tree version and depth. The evidence account supplies the selectors, tree ID and
metadata profile. A production system still needs to authenticate and publish these
records. The fixture has no instruction that creates or replaces them.

| Instruction | Input | Evidence profile |
| --- | --- | --- |
| `claim` | F1 tags, UTF-8 string, siblings | 0 |
| `claimCompact` | F2 selectors, UTF-8 string, siblings | 0 |
| `claimBinary` | F1 tags, byte vector, siblings | 1 |
| `claimCompactBinary` | F2 selectors, byte vector, siblings | 1 |

Each instruction checks exact framing and compares the supplied tags or selectors
with the corresponding account. The program computes the leaf itself. UTF-8 keeps
the original F1 leaf, so the selector mapping is trusted account state. The binary
leaf also commits to the program, tree ID and selectors. Both paths require the
sorted-pair Merkle root to match before setting `claimed`.

Within this program a successful F1 claim blocks F2 and vice versa. Two attempts in
one transaction fail together and roll back the write. Independently deployed programs
have distinct PDAs. The original two-account F1 program and its fixtures remain unchanged.
The new verifier preserves F1 instruction data but also requires the evidence account.

For the standard eight-account execution test, five extra read-only accounts model
the rest of the transaction. Both compact profiles use 1,208 signed bytes on v0 and
1,218 on v1. These tests exercise a synthetic claim with no asset transfer.

## Automatic proof execution planning

The [direct planner](proof-planning.md)
selects one atomic transaction offline. It does not contact an RPC, prompt a wallet,
sign or submit. Its inputs describe one program and one beneficiary. For the original
`f1` verifier, supply the trusted root and a complete UTF-8 proof. For the `evidence`
verifier, supply the authenticated context and an explicit metadata profile. The
caller checks the account snapshots, including the unclaimed flag, profile, network
and which program is deployed on the pinned cluster.

The planner reconstructs compact input before checking the leaf and the entire
Merkle path. It derives the verifier PDAs and checks the evidence address. Invalid
evidence, a changed sibling or a consumed claim stops planning for both envelopes.
The planner never substitutes another program to get around those checks.

Supply a separate capability report for each permitted version, collected for the
same cluster, endpoint and external wallets. Include the payer and every required
signer in `localSigners` or `wallets`. Local entries are addresses only. External
wallets must support signing and, for a shared transaction, partial signing.
Keep any surrounding instructions in `before` and `after`. Set compute and priority
fee fields on the corresponding version policy.

Automatic selection tries v0 F1, v0 F2, v1 F1 and v1 F2 in that order. Explicit
`version` and `format` choices restrict the search. The planner measures the full
packet with each eligible account layout. A supplied v0 lookup snapshot is used
only if it reduces the serialized size. v1 uses static addresses. During automatic
selection a newer table snapshot on the pinned cluster advances the minimum
simulation slot for both versions. If that slot reaches the end of the evidence
window, refresh the evidence before planning again. Unknown support,
missing signers, an exceeded limit or an unverified total fee cap blocks a candidate.
Inspect `candidates` for rejection reasons and signed byte counts. By default, if none
qualify, the result has `status: "blocked"` and no selected request. The batch stays intact.

The default `prepare` mode reserves space for the budget that simulation will set.
Its v0 fee estimate uses the requested compute ceiling. A total fee cap requires a
base quote for the signer set. Review the final simulated fee and message before
signing. In `fixed` mode the planner measures exactly the supplied resources and
returns no preparation options.

| Standard proof with eight accounts | v0 F1 | v0 F2 | Automatic choice |
| --- | ---: | ---: | --- |
| Fixed, no budget instruction | 1,284 | 1,208 | v0 F2 |
| Prepare, compute limit only | 1,324 | 1,248 | v1 F1 if qualified, 1,294 bytes |
| Prepare, five extra keys in one active lookup table | 1,203 | 1,127 | v0 F1 |

The [client tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/proof-planner.test.ts)
show how to pass `selected.request` and `selected.preparation` to `prepareTransaction`.
For example, with a verified claim and capability reports for a single local signer,
the application can prepare a transaction for review as follows.

```ts
const plan = await planProofExecution({
  claim, expectedGenesisHash, feePayer: authority.address,
  localSigners: [authority.address],
  v0: { capabilities: v0Report },
  v1: { capabilities: v1Report },
});
if (plan.status === "blocked") return plan.candidates;
const { request, preparation } = plan.selected;
if (!preparation) throw new Error("Expected a simulation plan");
const prepared = await prepareTransaction(rpc, request, preparation);
```

The [LiteSVM tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/integrations/proof-planner.test.ts)
execute fixed plans against the SBF verifier. Replan if the evidence expires or the
accounts, signers, resource policy or endpoint change.

## Temporary proof account

The [test deployment](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/proof-temporary.ts)
supports both direct formats, a temporary upload, incremental verification and
shared checkpoints. All routes use the same
claim record within this deployment. Pin a program that implements these instructions.
The original F1 and F2 programs cannot accept uploads.

Pass a second argument to `planProofExecution` to authorize planning a multi-transaction
upload. Obtain the rent exemption quote for `PROOF_BUFFER_SPACE` (6,408 bytes)
from the pinned cluster and choose a fresh u64 nonce for each session.

```ts
const result = await planProofExecution(request, {
  programAddress: verifiedProgram, nonce, expiresAtSlot,
  rentLamports, maxRentLamports, maxTransactions,
  stagingBaseFeeLamports, maxTotalFeeLamports,
});
if (result.status === "temporary") {
  const { open, writes, finish, cancel } = result.temporary;
  // Review open, then each write in order, then finish. Keep cancel for recovery.
}
```

Direct execution has priority. Only a size rejection on a qualified transport
can trigger an upload. A pinned F2 format excludes this route because the PDA
stores the complete canonical F1 bytes, even for reconstructed F2 input.
The planner measures each signed packet and picks the version with the fewest
transactions, preferring v0 on ties. Check `temporaryFailures` on a blocked result.

1. `open_proof` checks the authority, finalized evidence, expiry, proof length and
   rent ceiling. The fee payer funds the account. Seeds are UTF-8 `proof`, authority,
   SHA-256 of the complete proof without its discriminator, and the little-endian
   nonce. The account binds the claim and evidence addresses, root, tags, tree,
   selectors, profile and validity window.
2. `write_proof` accepts the next nonempty chunk from the authority at the exact
   current offset. Each step needs its own lifetime, signature collection and
   confirmation. Advance the simulation and account read slot to at least the last
   confirmation. After a timeout, check the signature and fetch the PDA before
   retrying. `nextProofUploadStep(plan, account, slot)` checks the owner, session
   and stored prefix against the original plan. A mismatch stops recovery.
3. `finish_proof` rechecks live evidence and verifies the complete digest, framing,
   metadata and Merkle path. The claim, surrounding instructions and refund commit
   together. If that transaction fails, earlier uploads remain available for retry
   or cancellation. If the PDA is missing, check the claim and signature status.
4. The authority can cancel at any time. At or after `expiresAtSlot` any signer can
   submit `cancelProofInstruction(plan, caller)` with a fresh transaction and fee
   quote. Cleanup requires a transaction. Only the original funder receives the rent.

The planner never signs or submits. The count and total fee estimate cover open,
writes and finish. Rent, retries and cancellation are separate. If the final batch
adds signers or surrounding instructions, supply a separate staging base fee quote
to enforce a total cap. Check actual fees and remaining budget before every signature.

## Incremental verification

Use `planIncrementalProofExecution` when you need a limit on Merkle work per
transaction. Incremental verification is opt-in. The existing direct and full-upload
planner keeps its selection order. Supply a verified evidence deployment and
either F1 or F2 input. Leave the direct `format` policy unset. The client checks
the entire proof before planning and reconstructs F2 against the pinned evidence.

Get the rent quote for `verificationSpace(metadata.length)`. The progress PDA
uses 233 bytes plus the metadata length, independent of the tree depth. For
32-byte metadata it occupies 265 bytes. At the 4,096-byte limit it occupies
4,329 bytes. The account retains its allocation until it closes.

```ts
const result = await planIncrementalProofExecution(request, {
  programAddress: verifiedProgram, nonce, expiresAtSlot,
  rentLamports, maxRentLamports, maxTransactions, maxTotalFeeLamports,
  maxSiblingsPerStep: 8,
});
if (result.status === "blocked") return result.failures;
const session = result.selected;
// After confirming open, fetch the progress PDA at or after the confirmation slot.
const step = nextVerificationStep(session, account, readSlot, lastConfirmedSlot);
```

1. `begin_verification` checks live evidence, beneficiary, expiry and rent.
   The PDA seeds are UTF-8 `verify`, authority, session commitment and u64 LE nonce.
   Use a new nonce for each attempt. Save the original proof, evidence and plan
   settings so you can reconstruct the same session after a restart.
2. `write_verification_metadata` accepts contiguous chunks of up to 512 bytes.
   The last write checks the metadata digest and profile, derives the canonical
   leaf on chain and clears the vector length. Metadata is public. An incorrect
   earlier write requires cancellation and a fresh session.
3. `advance_verification` checks the exact cursor and chunk commitment, then folds
   1 to 16 ordered siblings into the running node with the same sorted-pair
   Keccak operation as direct verification. The planner lowers the requested
   width when the packet ceiling requires it. The PDA stores the next cursor,
   node and remaining commitment. The last step must reach the live root.
4. `finish_verification` checks the evidence again, requires the exact depth,
   terminal commitment and root, consumes the shared claim and refunds the
   original funder. Surrounding instructions run in this transaction. If it
   rolls back, the verified root remains available for retry until expiry.

The planner commits to chunks from last to first. Start with
`SHA256("proof-end-v1")`. For each chunk, hash the concatenation of UTF-8
`proof-chunk-v1`, its first sibling index as u32 LE, the next commitment and
the raw 32-byte siblings. The session commitment is SHA-256 over UTF-8
`proof-session-v1`, the same evidence binding used by the complete upload,
SHA-256 of the metadata and the first chunk commitment. Only the Merkle
root authenticated by the claim record and evidence authorizes completion.

Confirm each step before fetching the account again. After an uncertain result,
check the signature first. `nextVerificationStep` compares the owner, address,
account layout, participants, session, slot and stored progress against the plan.
It returns the next write, advance or finish and raises the minimum simulation
slot to the read slot in prepare mode. A missing account may mean the session
already closed. Check the claim before starting over.

The authority can cancel with `session.cancel`. At expiry any signer can build
`cancelVerificationInstruction(session, caller)` and pay for cleanup. Both
paths refund only the original funder. The transaction and fee caps cover
the successful path. Budget separately for cancellation and retries.

## Shared authenticated checkpoints

Two beneficiaries can reuse a subtree when their first nine siblings lead to
the same node and the next fourteen lead from that node to the same finalized
root. This test profile requires depth 23. A matching market ID alone is
insufficient. Other tree layouts still use the existing proof routes.

### Publish once

Use `planCheckpointPublication(request, options)` with an unclaimed evidence
record, a complete F1 or F2 proof and the verified program address. Leave
`format` unset. Keep claim instructions out of the publication transaction.
The fee payer funds the 120-byte PDA. Pass the current rent exemption quote
as `rentLamports` and the approved ceiling as `maxRentLamports`.

The client checks all 23 siblings and sends the subtree root plus the 14
market siblings. The program authenticates that path against the current
record and evidence before creating the account. Publication leaves the
beneficiary's replay flag unchanged. If another publisher wins the race,
fetch the confirmed account and validate it before reuse.

The PDA seeds are UTF-8 `checkpoint`, the scope digest and the subtree root.
The scope is SHA-256 of the following fields in order. Integers use little-endian encoding.

| Fields | Encoding |
| --- | --- |
| Domain | UTF-8 `proof-checkpoint-9-v1` |
| Program, finalized root, network, market, checkpoint | 32 bytes each |
| Tree version and full depth | u8 each |
| Market ID, checkpoint sequence, policy version | u64, u64, u32 |
| Tree ID and metadata profile | 32 bytes, u8 |
| First valid slot and exclusive end slot | u64 each |

The account stores its discriminator, scope, subtree root, original funder,
creation slot and exclusive end slot. Beneficiary addresses stay out of the
shared key. Each claim authenticates its own signer, record and evidence.

### Reuse and expiry

Locate the candidate PDA with `await getCheckpointAddress(request.claim)`
using the nine observation siblings. This only computes a lookup address.
Pass `planCheckpointClaim(request, account)` a confirmed snapshot from the
pinned cluster with `address`, `programAddress`, `executable`, `data` and
the read `slot`. Use the original F1 tags or F2 selectors, metadata and the
first nine siblings in the request. A full path also works and the planner
checks its upper portion before dropping it. The evidence depth stays 23.
The direct F1 and F2 verifiers still require all 23 siblings for this tree.

The claim reads the cache without a write lock. It checks the live scope
and validity window, derives the beneficiary's leaf, verifies the nine
siblings and consumes the same claim record as the other routes. Missing,
expired or mismatched entries stop planning. No cache miss spends rent.
At expiry anyone can submit `closeCheckpointInstruction(programAddress,
account, caller)` with a fresh snapshot. Only the original funder receives
the refund. There is no early eviction or update instruction.

### Local measurements

The [LiteSVM test](https://github.com/MMO-Coin/TypeHelm/blob/main/test/integrations/proof-checkpoint.test.ts)
uses two signers for publication and one for claims, fixed resources, no
lookup tables and no extra accounts. It encodes signed packets, simulates
direct F2 and executes cached claims against the same SBF deployment.

| Test case | Publication bytes | Direct F2 bytes | Cached claim bytes |
| --- | ---: | ---: | ---: |
| v0, 32-byte UTF-8 metadata | 934 | 1,043 | 608 |
| v1, 34-byte binary metadata | 944 | 1,055 | 620 |

Both claims save 435 bytes. Removing 14 hashes and the 20-byte selector
header saves 468 bytes. The extra static account and its index cost 33.
For these layouts, three claims recover the publication bytes, excluding
cleanup. Publication and cleanup each have their own fee, and the funder
locks rent until cleanup. The test logs compute units separately because
PDA derivation costs can vary with the keys.

## Hybrid execution planning

The [proof benchmarks](proof-benchmarks.md) compare packet capacity, compute,
fees and refundable rent across the direct, cached and session routes.

Use `planHybridProofExecution` when the same
claim can take several routes. It accepts the usual `ProofExecutionRequest`
and an optional policy. The planner works offline. It never fetches
accounts, publishes a checkpoint, signs a transaction or sends funds.
The existing planners keep their original selection rules.

```ts
const result = await planHybridProofExecution(request, {
  checkpoint: confirmedCheckpoint, // null if the lookup found no account
  temporary: uploadOptions,
  incremental: verificationOptions,
  maxSiblingsPerInstruction: 16,
  maxTransactions: 20,
  maxTotalFeeLamports: 100_000n,
})
```

With a 23-sibling path and the limits above, an authenticated checkpoint
lets the verifier check nine siblings in one transaction. On a miss, the
full path needs at least two incremental verification steps. A temporary
upload still checks all 23 siblings at finish, so it exceeds the limit.
The sibling limit bounds Merkle work. Use simulation to measure compute units.

### How the planner chooses

1. Check the proof, evidence, signers, wallet support and transport settings.
   A version pin restricts every route. An explicit `format` selects only
   direct F1 or F2. The original two-account verifier supports only F1.
2. Compare direct packets with a read-only checkpoint claim if the caller
   supplied a confirmed account. A stale or mismatched account fails validation.
   A miss allows fallback only with a full path. Nine observation siblings
   alone cannot prove a depth-23 root.
3. If no single transaction qualifies, consider the session types the caller
   enabled. Each needs its own rent quote, rent cap, nonce, expiry and transaction
   limit. Sessions can address packet size or a sibling limit. They cannot
   bypass a missing signer or an unsupported transport.
4. Prefer fewer transactions. For a tie, compare total fees if every tied
   route has a quote, then prefer less locked rent, v0 and fewer siblings
   per instruction. F1 wins a remaining direct tie.

`result.candidates` reports costs or rejection reasons for the routes checked.
A blocked result has no selected plan. Otherwise, switch on `result.selected.route`.
For `direct` and `checkpoint`, use the request and preparation settings in
`result.selected.plan`. For `temporary` and `incremental`, keep that plan and
resume from confirmed state with `nextProofUploadStep` or `nextVerificationStep`.
Replanning after opening a session can choose a different PDA.

Totals cover the successful path through finish, excluding cancellation and
retries. Rent is separate. A total fee cap requires a base fee for each step.
Supply `stagingBaseFeeLamports` when the claim batch has a different signer
set or surrounding instructions. Recheck the remaining budget before sending
each transaction if fees change.

## Sponsored claims

Use `planSponsoredProofExecution(request, policy)`
for a claim with a separate fee payer. The sponsor supplies independent pins for
the cluster, verifier, authority and payer. Both participants sign each packet.
The sponsor pays the transaction fees and funds any approved session. Closing
that session refunds rent to the original funder.

```ts
const result = await planSponsoredProofExecution(request, {
  sponsor: payer.address,
  authority: claimant.address,
  expectedGenesisHash,
  programAddress,
  maxPriorityFeeLamports: 500n,
  maxTotalFeeLamports: 12_000n,
  maxTransactions: 1,
})
if (result.status === "planned") {
  const prepared = await result.prepareNext(rpc)
  // Review the prepared message and its final fee before signing.
  const signed = await signPreparedTransaction(prepared, [payer, claimant])
  const receipt = await submitAndConfirmTransaction(prepared, signed, { rpcEvidence })
}
```

Set `request.feePayer` to the sponsor and include both signer addresses in
the local signer or wallet lists. Quote the base fee for the complete signer
set on each candidate transport. The helper checks the priority cap and the
total fee budget during planning. Simulation enforces each step's allocation
again. The sponsor must approve rent separately through the session options.
The helper accepts only isolated claims in preparation mode. It rejects extra
instructions and any use of the sponsor as a remaining account.

For a temporary or incremental plan, call `prepareNext(rpc)` for the open
step. After each confirmation, read the session PDA on the same endpoint.
Pass its `address`, `programAddress`, `data` and read `slot` to
`prepareNext(rpc, state)`. The authenticated cursor cannot move backwards,
even within one slot. Calls for the same step reuse the prepared transaction.
Keep that object and its signature. On `CONFIRMATION_UNKNOWN`, call
`confirmSubmittedTransaction(prepared)` before considering a retry.
The in-memory submission guard lasts for one prepared transaction. Across
process restarts, reconcile stored signatures and on-chain state first.

## Historical claim decoding

`readProofTransaction(rpc, signature, options)`
uses the transaction reader to check the cluster, signed message and every
signature for legacy, v0 and v1 transactions. Supply `expectedGenesisHash`,
`programAddress` and the deployed `verifier` profile (`f1` or `evidence`).
An optional generated `client` decodes transaction-wide logs and CPI events
for that program. The proof fixtures do not emit a claim event.

A missing transaction returns `null`. The reader lists top-level claim
instructions in `attempts`. Only a successful transaction contributes
`claims` or `events`. Missing metadata means the outcome is unknown.
The RPC supplies execution status, slot and logs outside the signed message.

For independent reconstruction, supply an `archives` entry per claim with
the pinned genesis hash, signature, top-level instruction index, metadata
profile and authenticated evidence context at execution. Derive the index
from the signed message because budget instructions can change it. A cached
claim also needs the checkpoint account from that slot. The archive provider
must establish the state at the instruction, including ordering within the
slot. The reader never fetches current market data as a historical substitute.

| Available evidence | Reconstruction result |
| --- | --- |
| F1 payload alone | `decoded` exposes the complete proof without an independent root check. |
| F2 without historical evidence | `unresolved` retains the compact selectors and path. |
| F1 or F2 with matching evidence | `verified` checks the complete path against the archived root. |
| Cached claim with both snapshots | `verified` checks the scoped account and nine observation siblings. |
| Missing checkpoint or session finish alone | `unresolved` identifies the checkpoint or session PDA. |

A mismatched archive fails validation. Uploads and incremental advances
do not count as claims. A finish instruction identifies the funder and
session but does not contain the proof bytes from earlier transactions.
