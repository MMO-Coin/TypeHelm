# Transaction compatibility inventory

This inventory tracks the v0 client and wallet interfaces. Use it with the
[transaction architecture and test instructions](transaction-architecture.md) when reviewing changes to Kit,
wallets, RPCs or generated clients. The baseline covers v0. TypeHelm exposes no v1 or v2 switch, ML-DSA-44
signer, or migration API. A dependency's capabilities alone do not establish end-to-end support.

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
| [Generated send and simulation](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/clientgen.ts) | `sendInstructions` and `simulate` each construct v0 independently. Views call simulation. Kit owns wire encoding, signature slots and signing. | Check both paths. An unsigned simulation cannot verify wallet support, signature validity or fee affordability. Existing clients contain their own copy of the generated helpers. |
| [Generated event readers](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/clientgen.ts) | `watchEvents` uses the notification signature and a JSON [getTransaction](https://solana.com/developers/docs/rpc/http/gettransaction) request capped at version 0. `cpiData` resolves static keys, then loaded writable and read-only keys. | The RPC read cap is independent of message construction. Parsing loaded addresses from a response does not mean the sender builds [lookup table transactions](https://solana.com/developers/docs/core/transactions/versioned-transactions). |
| [IDL publishing](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/idlpublish.ts) | `publishIdl` uses a separate Kit v0 planner and executor. Each write gets a blockhash, signatures and a wire payload. `rpcChain` submits base64 and polls status by signature. | Canonical publication requires the upgrade authority. Non-canonical metadata is scoped to the author. Check direct writes and multi-transaction buffer updates separately. Success returns the metadata address. |
| [Keys](https://github.com/MMO-Coin/TypeHelm/blob/main/src/keys.ts), [CLI](https://github.com/MMO-Coin/TypeHelm/blob/main/src/cli.ts) | `readKeypair` expects a 64-byte Solana CLI keypair file. `loadOrCreateKeypair` generates Ed25519 keys. IDL publication imports the configured bytes with Kit. | The 64 bytes here store local key material. The separate 64-byte v0 signature is part of the wire transaction. Never copy private key files into fixtures. |
| [Deployment](https://github.com/MMO-Coin/TypeHelm/blob/main/src/workspace.ts), [CLI checks](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/doctor.ts) | `deployArgs` delegates deployment to the Solana CLI. The CLI can resolve signer URIs that TypeHelm passes through. | Deployment has its own wallet and transport requirements. The generated client tests cannot certify the external CLI's transaction version. |
| [Local validator smoke tests](https://github.com/MMO-Coin/TypeHelm/blob/main/scripts/smoke.ts) | `sendRaw` builds v0 and derives the signature. Both JSON and base64 transaction reads specify version 0 as the maximum. | Preserve confirmation, event attribution and fee inspection. These tests require a validator and are separate from the local LiteSVM checks. |

There is no general authority rotation workflow in the generated client. Programs define which authority can
change state. A migration would need program-specific authorization, proof of the replacement authority,
replay protection and a recovery policy. Publishing metadata, changing a local key file or paying a fee does
not transfer an existing program's authority.

## Test infrastructure

| Path | What the baseline checks | Limit |
| --- | --- | --- |
| [Wire suite](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/transaction-v0-baseline.test.ts), [vectors](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/v0.json) | Three deterministic v0 messages, exact unsigned wire sizes, signer roles, PDA, compute budget instruction, batch order and simulation options. | Mock RPC. No execution, confirmation or fee quote. |
| [Client runtime](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/client-runtime.test.ts), [LiteSVM RPC](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/svmrpc.ts) | Verified sponsored send, missing signer rejection, payer signature, views, errors, log and CPI events, and the RPC version cap. | The adapter indexes successes by signature, records failed logs, reports synthetic slots and returns only the primary signature and static account keys in its JSON view. It cannot validate a real RPC's version handling. |
| [Client tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/client.test.ts), [harness](https://github.com/MMO-Coin/TypeHelm/blob/main/test/harness.ts) | The harness sends single and batched v0 instructions. Client generation is compared with the [counter](https://github.com/MMO-Coin/TypeHelm/blob/main/test/golden/counter.client.ts) and [ledgerbook](https://github.com/MMO-Coin/TypeHelm/blob/main/test/golden/ledgerbook.client.ts) snapshots. | Snapshots protect emitted source. The wire suite checks serialized output separately. |
| [Testing API](https://github.com/MMO-Coin/TypeHelm/blob/main/src/testing.ts), [tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/cli/testing.test.ts) | `programHarness` builds v0. Tests cover optional accounts supplied and omitted, return values and events after an Ed25519 precompile. | The precompile fixture uses Ed25519-specific offsets. They belong to its instruction data. |
| [Stake helpers](https://github.com/MMO-Coin/TypeHelm/blob/main/src/testing-stake.ts), [tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/cli/testing-stake.test.ts) | Vote account creation, stake account creation and delegation use v0. The tests also have an independent v0 transaction helper. | These paths bypass the generated client. |
| [IDL tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/idlpublish.test.ts), [chain adapter](https://github.com/MMO-Coin/TypeHelm/blob/main/test/chain-helpers.ts) | Assert v0 on initial and buffered writes. Check authorization and fetch the published data back. | The local chain decodes and submits to LiteSVM without real RPC polling. |
| [Phoenix helper](https://github.com/MMO-Coin/TypeHelm/blob/main/showcase/test/phoenix-cpi.ts), [compute budget examples](https://github.com/MMO-Coin/TypeHelm/blob/main/showcase/test/percolator-v16-helpers.ts) | The showcase has an independent v0 builder and callers that supply budget instructions. | These are separate showcase paths. The focused suites do not run them. |

## Dependency and release checks

The [manifest](https://github.com/MMO-Coin/TypeHelm/blob/main/package.json) and [lockfile](https://github.com/MMO-Coin/TypeHelm/blob/main/pnpm-lock.yaml) define the baseline. No upgrade is required
for these v0 checks.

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
