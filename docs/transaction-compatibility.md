# Transaction compatibility inventory

Generated clients default to v0. The [transaction runtime](transaction-planning.md) adds planned v0
and [opt-in v1](transaction-v1.md). The reader also accepts legacy transactions. The compiler and
IDL keep the same signer roles. There is no v2 builder, ML-DSA-44 signer or migration API.

## Qualification results

| Environment | What passed | Scope |
| --- | --- | --- |
| Offline, Kit 8.5.0 | Three frozen v0 transactions and [seven v1 vectors](proof-formats.md#transaction-compatibility), exact sizing, resource and fee policy, legacy/v0/v1 history, wallet and RPC rejection | Deterministic vectors and test doubles |
| LiteSVM 1.6.1 | Signed F1 claim at 1,294 bytes on v1 and 1,086 bytes on v0 with fewer accounts. Invalid proofs, replay and atomic rollback checked. | Native program execution with a preloaded claim record |
| Local Agave 3.1.10 | Legacy history and sponsored v0 (412 bytes) | Explicit v0-only run. The v1 feature was inactive. |
| Local Agave 4.5.2 | Legacy history, sponsored v0 (412 bytes) and v1 (1,342 bytes), fee quotes matched receipts, signature checks, confirmation, log and CPI events, views, owner rejection and blockhash expiry | Fresh loopback ledger, generated clients, disposable Kit signers |
| Public clusters and external wallets | Untested | Qualify each provider, wallet and signing method independently |

The [proof SDK](proof-architecture.md) also passed direct F1 and F2, sponsored F2,
shared checkpoint claims, complete uploads and incremental verification on Agave
3.1.10 (v0) and 4.5.2 (v0 and v1). Each confirmed transaction was read back through
the public API. The tests distinguish successful claims from staging writes and
check the [historical evidence requirements](proof-formats.md#historical-claim-decoding).
The isolated V2 experiment contributes no runtime dependencies or production versions.

The [standard F1 proof](proof-formats.md#f1-payload)
contains 872 bytes with 23 siblings and 32 bytes of metadata. With eight instruction accounts and one
signer, the same claim measures 1,284 bytes on v0 and 1,294 on v1. v0 exceeds its ceiling by 52 bytes.
Removing six read-only sizing references lets the two-account v0 case execute. The local validator
case uses a different batch. It combines a signed claim, two tally updates, a separate payer and
a 500-lamport priority fee. The claim succeeds in one transaction without a temporary proof account.
The fixture uses a synthetic tree and a trusted root set at genesis. Production accounts, proof data
and fees need their own measurements.

Follow the [qualification commands](transaction-architecture.md#running-the-checks) to repeat these checks.

## Programs and IDLs

| Source | Current contract | Compatibility risk |
| --- | --- | --- |
| [Language declarations](../lib/typesol.d.ts), [IDL generation](https://github.com/MMO-Coin/TypeHelm/blob/main/src/compiler/idl.ts) | `Signer`, signed constraints and accounts that sign during initialization produce a signer flag. The IDL also describes writability, fixed addresses, optional accounts, seeds and relations. | The flag carries no signature algorithm, transaction version or key material. Changing it can alter instruction account privileges for every client. |
| [Instruction entry](https://github.com/MMO-Coin/TypeHelm/blob/main/src/compiler/emit/function.ts), [CPI](https://github.com/MMO-Coin/TypeHelm/blob/main/src/compiler/emit/cpi.ts), [runtime](../runtime/typesol_rt.h) | `ts_check_signer` reads the account's signer privilege. Addresses remain 32 bytes. A program may sign for a PDA using its seeds during CPI. | Off-curve status alone proves neither PDA ownership nor signer authority. A PDA is not a fee payer keypair. Keep seed, owner and signer checks distinct. |
| [Builtin calls](https://github.com/MMO-Coin/TypeHelm/blob/main/src/compiler/emit/calls.ts), [runtime](../runtime/typesol_rt.h) | `verifyEd25519` uses `ts_ed25519_verified` to match the precompile program, inline instruction references, 32-byte key and message. The precompile verifies the signature. | This check is specific to Ed25519. The 64-byte buffer in the separate secp256k1 recovery path also belongs to that builtin. Neither supplies a generic transaction signature parser. |
| [Token metadata emitter](https://github.com/MMO-Coin/TypeHelm/blob/main/src/compiler/emit/token.ts) | A 1,232-byte buffer bounds token metadata instruction construction. | The same number appears in the v0 packet limit. Changing this buffer would change generated program code and needs its own justification. |

## Sending, reading and signing

| Source | Current contract | What to check during review |
| --- | --- | --- |
| [Client generator](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/clientgen.ts), [client API](client.md) | Builders return Kit instructions. A required signer input can be a `TransactionSigner` or an `Address`. The resolver can supply a default signer. | Preserve account order, roles, optional placeholders, PDA derivation, remaining accounts and discriminators. An address does not supply a signature. |
| [Generated send and simulation](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/clientgen.ts) | Default calls use Kit v0. With `clientTransactionOptions`, sends, simulations and views use the selected runtime. | Rebuild old clients to opt in. An unsigned simulation cannot verify wallet support, signature validity or fee affordability. |
| [Generated event readers](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/clientgen.ts) | `watchEvents` defaults to JSON history capped at v0. With transaction options it fetches signed base64 history up to the chosen version. | Check log and CPI attribution with static keys followed by loaded writable and read-only keys. |
| [IDL publishing](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/idlpublish.ts) | `publishIdl` uses a separate Kit v0 planner and executor. Each write gets a blockhash, signatures and a wire payload. `rpcChain` submits base64 and polls status by signature. | Canonical publication requires the upgrade authority. Non-canonical metadata is scoped to the author. Check direct writes and multi-transaction buffer updates separately. Success returns the metadata address. |
| [Keys](https://github.com/MMO-Coin/TypeHelm/blob/main/src/keys.ts), [CLI](https://github.com/MMO-Coin/TypeHelm/blob/main/src/cli.ts) | `readKeypair` expects a 64-byte Solana CLI keypair file. `loadOrCreateKeypair` generates Ed25519 keys. IDL publication imports the configured bytes with Kit. | The 64 bytes here store local key material. The separate 64-byte v0 signature is part of the wire transaction. Never copy private key files into fixtures. |
| [Deployment](https://github.com/MMO-Coin/TypeHelm/blob/main/src/workspace.ts), [CLI checks](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/doctor.ts) | `deployArgs` delegates deployment to the Solana CLI. The CLI can resolve signer URIs that TypeHelm passes through. | Deployment has its own wallet and transport requirements. The generated client tests cannot certify the external CLI's transaction version. |
| [Existing smoke tests](https://github.com/MMO-Coin/TypeHelm/blob/main/scripts/smoke.ts) and [transaction qualification](https://github.com/MMO-Coin/TypeHelm/blob/main/scripts/smoke-transactions.ts) | The original smoke path stays on v0. Transaction qualification starts its own validator and requires v1 by default. | A v0-only run leaves v1 unqualified. |

There is no general authority rotation workflow in the generated client. Programs define which authority can
change state. A migration would need program-specific authorization, proof of the replacement authority,
replay protection and a recovery policy. Publishing metadata, changing a local key file or paying a fee does
not transfer an existing program's authority.

## Test infrastructure

| Path | What the baseline checks | Limit |
| --- | --- | --- |
| [Wire suite](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/transaction-v0-baseline.test.ts), [vectors](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/v0.json) | Three deterministic v0 messages, exact unsigned wire sizes, signer roles, PDA, compute budget instruction, batch order and simulation options. | Mock RPC. No execution, confirmation or fee quote. |
| [v1 wire suite](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/transaction-v1-baseline.test.ts), [vectors](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/v1.json) | Counter simulations, priority fee omission versus explicit zero, sponsored batch, F1 signer layouts and the 4,096-byte boundary. | Unsigned bytes. The F1 addresses serve only to measure wire size. |
| [Client runtime](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/client-runtime.test.ts), [LiteSVM RPC](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/svmrpc.ts) | Verified sponsored send, missing signer rejection, payer signature, views, errors, log and CPI events, and the RPC version cap. | The adapter indexes successes by signature, records failed logs, reports synthetic slots and returns only the primary signature and static account keys in its JSON view. It cannot validate a real RPC's version handling. |
| [Client tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/client.test.ts), [harness](https://github.com/MMO-Coin/TypeHelm/blob/main/test/harness.ts) | The harness sends single and batched v0 instructions. Client generation is compared with the [counter](https://github.com/MMO-Coin/TypeHelm/blob/main/test/golden/counter.client.ts) and [ledgerbook](https://github.com/MMO-Coin/TypeHelm/blob/main/test/golden/ledgerbook.client.ts) snapshots. | Snapshots protect emitted source. The wire suite checks serialized output separately. |
| [Testing API](https://github.com/MMO-Coin/TypeHelm/blob/main/src/testing.ts), [tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/cli/testing.test.ts) | `programHarness` builds v0. Tests cover optional accounts supplied and omitted, return values and events after an Ed25519 precompile. | The precompile fixture uses Ed25519-specific offsets. They belong to its instruction data. |
| [Stake helpers](https://github.com/MMO-Coin/TypeHelm/blob/main/src/testing-stake.ts), [tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/cli/testing-stake.test.ts) | Vote account creation, stake account creation and delegation use v0. The tests also have an independent v0 transaction helper. | These paths bypass the generated client. |
| [IDL tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/idlpublish.test.ts), [chain adapter](https://github.com/MMO-Coin/TypeHelm/blob/main/test/chain-helpers.ts) | Assert v0 on initial and buffered writes. Check authorization and fetch the published data back. | The local chain decodes and submits to LiteSVM without real RPC polling. |
| [Phoenix helper](https://github.com/MMO-Coin/TypeHelm/blob/main/showcase/test/phoenix-cpi.ts), [compute budget examples](https://github.com/MMO-Coin/TypeHelm/blob/main/showcase/test/percolator-v16-helpers.ts) | The showcase has an independent v0 builder and callers that supply budget instructions. | These are separate showcase paths. The focused suites do not run them. |

## Dependency and release checks

The [manifest](https://github.com/MMO-Coin/TypeHelm/blob/main/package.json) and [lockfile](https://github.com/MMO-Coin/TypeHelm/blob/main/pnpm-lock.yaml) define the baseline. Test the packed archive in a fresh consumer before release. The consumer compiles against the public declarations and runs both size estimates.

| Dependency | Baseline | Evidence needed before broadening support |
| --- | --- | --- |
| `@solana/kit` | Manifest `^8.5.0`, vectors recorded with 8.5.0 | Recheck message and signature codecs, wallet signing, size checks, confirmation and transaction reads together. |
| `@solana-program/program-metadata` | 0.11.0 | Check plan splitting, temporary buffer signers, canonical authority and failure reporting. |
| `litesvm` | 1.6.1 in development, optional peer for consumers | Check the native binding for the test host, signature verification, execution and RPC adapter behavior. |
| `@anchor-lang/core` | 1.2.1 in development | Compare IDL layouts, account roles and encoding against the Anchor fixtures. |
| [Solana toolchain in CI](https://github.com/MMO-Coin/TypeHelm/blob/main/.github/workflows/ci.yml) | Installation step references v3.1.10 | Record the actual validator, RPC and wallet capabilities separately from the SBF compiler version. |

Keep v0 as the reference for existing callers. A change in wire bytes, account privileges, instruction order,
payer signature, confirmation behavior or error handling needs an explicit compatibility review. These checks
make no claim about post-quantum signatures, off-curve wallet support, hardware wallets or live cluster activation.
