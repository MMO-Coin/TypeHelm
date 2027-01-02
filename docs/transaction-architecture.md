# Transaction architecture

TypeHelm's generated client defaults to Solana v0. Pass `clientTransactionOptions` to select v0 or v1 with
resource estimation and signature checks. An application can also take the generated instructions
and assemble a transaction itself. The [client guide](client.md) covers optional fee estimates, swap planning and delivery.
This page covers both paths and the fixtures that protect the default v0 wire format.

The [proof SDK](proof-architecture.md) plans claims over these same transaction versions. The [execution SDK](execution-architecture.md) adds a journal, explicit per-step approval, fee limits and receipt reconciliation. Use one submission path for a prepared packet. A journal signature cannot recreate a signed packet or authorize a replacement.
The [compatibility inventory](transaction-compatibility.md) records the qualification results.
See [transaction planning](transaction-planning.md) for manual approval and [v1](transaction-v1.md) for endpoint requirements.

## Where the program ends and the client begins

Consider a counter increment paid for by a sponsor. The instruction names the counter authority and the writable
counter account. The sponsor can pay the transaction fee without gaining permission to increment the counter.

1. The [compiler](https://github.com/MMO-Coin/TypeHelm/blob/main/src/compiler/idl.ts) records the authority's signer flag and the counter's writable flag in the
   IDL. The emitted program checks the signer privilege supplied by Solana and enforces the program's account
   constraints. The same instruction works when the authority pays its own fee.
2. The [client generator](https://github.com/MMO-Coin/TypeHelm/blob/main/src/tools/clientgen.ts) emits a standalone TypeScript module that uses `@solana/kit`.
   The builder encodes the discriminator and arguments, resolves accounts and builds the ordered account metas.
   It can derive PDAs, represent an absent optional account with the program address, and append remaining accounts.
3. The caller chooses a fee payer and supplies instructions in execution order. Kit compiles the account list and
   merges privileges. The payer comes first. If the authority pays, one signature covers both roles. A separate
   payer and authority require two signatures.
4. The program sees the accounts passed to its instruction. It must check which account has authority over the
   state being changed. A transaction ID, a successful simulation or a fee payment cannot establish that authority.

The IDL's `signer` flag describes a required privilege. An invocation can also receive a signer privilege through
a program signing for its PDA during CPI. The [runtime](../runtime/typesol_rt.h) checks `is_signer` in
`ts_check_signer`. It does not parse the transaction's signature array. The explicit `verifyEd25519` builtin
checks evidence from a separate precompile instruction for an application message. Keep that check separate from
ordinary transaction signing.

The SBPF target selects the program's machine code. Changing that target does not select a transaction format.
The compiler, program ABI and IDL have no transaction version setting.

## Default generated client paths

| Call | What happens |
| --- | --- |
| `sendInstructions` | Fetch a recent blockhash and its expiry, create a v0 message, attach the payer signer and append the supplied instructions. Kit collects the signatures, sends and confirms. The default commitment is `confirmed`. The caller can supply a commitment and abort signal. Success returns Kit's `Signature`. |
| `simulate` | Compile v0 with a payer address and unsigned signature slots. Send base64 to `simulateTransaction` with `sigVerify: false` and `replaceRecentBlockhash: true`. Return the error, logs and units consumed. Only expose return bytes when the returning program matches this client. |
| `views` | Build the read instruction, simulate it and decode the return value. A successful view leaves chain state unchanged. |
| `watchEvents` | Ignore failed log notifications. Yield log events with the transaction signature. When an RPC is supplied and the program invoked itself, fetch JSON by signature with `maxSupportedTransactionVersion: 0` to recover CPI events. |
| `eventsOf` | Read logs and match inner instructions to the program using the transaction's account keys. Without those keys only log events can be attributed. |

Passing a bare address for a signer can be useful while building or simulating instructions. Sending requires
a signing source for every required address. The default calls use Kit directly. Passing `{ version: 0 }`
to `simulate` or `sendInstructions` keeps the same wire format and RPC calls.

## Selecting a transaction version

Regenerate the client with `typehelm build` or `typehelm client`. The generated file still imports only Kit.
Import the optional helper in your application. Here, `expectedGenesisHash` identifies the intended cluster
and `rpcEvidence` records the provider capabilities you verified for this RPC instance, cluster and version.

```ts
import { clientTransactionOptions, readTransaction } from "@typehelm/cli/transactions";

const transactions = clientTransactionOptions({ version: 1, expectedGenesisHash, rpcEvidence });
const ix = await ledgerbook.file({ who: signer, book }, { amount: 100n, note: "rent", memo: null });
const preview = await ledgerbook.simulate(rpc, signer.address, [ix], transactions);
if (preview.err !== null) throw new Error(preview.logs.join("\n"));
const signature = await ledgerbook.sendInstructions({ rpc }, signer, [ix], transactions);
const tx = await readTransaction(rpc, signature, { expectedGenesisHash });
if (tx && tx.err === null) console.log(ledgerbook.eventsOf(tx));
```

Simulation and views run an unsigned resource probe and return the final simulation's result.
They can run without `rpcEvidence`. Pass the options after the view's last argument.
For v0 views, the client places its budget instructions before the view so the RPC keeps the return data.
For ordinary v0 batches it appends them to preserve the caller's instruction indices.
Sending prepares a fresh transaction, checks the fee caps and collects the payer and instruction signers.
External wallet signers need matching entries in `wallets`. The provider must support both submission and
confirmation. The client submits once and polls for confirmation. It never retries as another version.

Use `watchEvents(rpcSubscriptions, { rpc, abortSignal, transactions })` to fetch signed transaction bytes for
CPI events. The selected version caps the history request. The reader checks the cluster and signatures.
Execution metadata, including addresses loaded from v0 lookup tables, comes from the RPC.

## Size, fees and identity

For [Solana v0](https://solana.com/developers/docs/core/transactions/transaction-structure), the transaction must fit
in 1,232 bytes including the signature count, signatures and message. Each Ed25519 signature occupies 64 bytes.
The first signature belongs to the payer and serves as the transaction ID. TypeHelm uses that value for confirmation,
lookups and event correlation.

An extra signer can cost more than 64 bytes. In the [counter fixtures](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/v0.json),
adding a separate payer adds a 32-byte account key and a 64-byte signature slot. The resulting 96-byte increase
applies to this account list. In other cases the extra key might already be present. Measure the serialized
transaction, including any compute budget instructions.

The default helper preserves the caller's budget instructions. It does not estimate a priority fee or split an
oversized batch. Simulation reports execution units, which do not establish the final fee. IDL publishing has its
own planner and can split a large metadata update across several transactions.

## Proof transactions

The [proof SDK](proof-architecture.md) builds verifier instructions and compares
qualified v0 and v1 packets. Its [planner](proof-planning.md) returns a transaction
request and preparation settings for each selected step. The transaction runtime owns
simulation, signing, submission and confirmation. A session needs a separate approval
for each transaction. Confirm each step before reading the next cursor.

Run `pnpm smoke:proofs` for direct, sponsored, cached and resumable claims. The
script imports the public SDK, checks signed history against the disposable ledger
and compares the final state with the expected claim and refund.

## What the baseline protects

The [wire tests](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/transaction-v0-baseline.test.ts) generate a fresh client from
[the counter example](https://github.com/MMO-Coin/TypeHelm/blob/main/examples/counter.ts) and capture the RPC request. The reference vectors were assembled
independently from explicit account roles and instruction bytes with Kit 8.5.0 and transaction version 0.
The JSON contains public addresses and a fixed blockhash. No signing keys are needed.

| Fixture | Instructions in order | Signer slots | Wire bytes |
| --- | --- | ---: | ---: |
| `ownerPays` | Increment by 5 | 1 | 221 |
| `sponsored` | Increment by 5 with a separate payer and read-only authority | 2 | 317 |
| `batch` | Set the limit to 400,000 compute units, initialize the derived counter, increment by 5 with one extra read-only account | 2 | 436 |

Each case compares the full unsigned wire data to an explicit Kit v0 transaction. The frozen message bytes,
header, static keys, signer order, program order and total length also catch changes shared by Kit and the generated
client. The batch checks that initialization makes the authority writable across the transaction.

The [runtime test](https://github.com/MMO-Coin/TypeHelm/blob/main/test/client/client-runtime.test.ts) uses fresh local signers and a separate LiteSVM with
signature verification enabled. It compares the signed bytes to Kit v0, checks the payer's signature against the
returned ID and recorded transaction, and reads the resulting state. Omitting the owner's signer must fail before
submission even when simulation succeeds.

## Running the checks

With the repository's dependencies already installed, run the wire tests without a validator or SBF compiler.

```sh
pnpm exec vitest run test/client/transaction- test/client/proof- --maxWorkers=2
```

For execution tests use a host with the LiteSVM native binding and the repository's SBF toolchain. Build the CLI
first because the parallel test starts separate CLI processes. The Anchor integration cases also need
`anchor_zerocopy.so` and `anchor_vault.so` in `test/anchor-twins/target/deploy/`. Check the skipped count.

```sh
pnpm build
pnpm exec tsc -p tsconfig.test.json
CI_REQUIRE_ALL=twins pnpm exec vitest run test/client test/cli/proof-benchmarks.test.ts test/cli/testing.test.ts test/cli/testing-stake.test.ts \
  test/integrations/proof-f1.test.ts test/integrations/proof-f2.test.ts test/integrations/proof-planner.test.ts \
  test/integrations/proof-temporary.test.ts test/integrations/proof-checkpoint.test.ts test/integrations/proof-hybrid.test.ts \
  test/integrations/proof-sponsorship.test.ts test/integrations/crypto.test.ts test/cli/workspace.test.ts \
  test/cli/release-check.test.ts --maxWorkers=2
```

If a wire fixture fails, compare the decoded header, keys and instructions before changing the fixture. Verify any
intentional byte change against an independently assembled Kit v0 message. Keep the prior v0 contract visible
during review.

For proof packet sizing, resource measurements and competing claims, see the
[proof benchmarks](proof-benchmarks.md). Run the validator checks separately from the offline matrix.

### Local validator

Run `pnpm smoke:transactions` after the build. Put a compatible `solana-test-validator` on
`PATH`. The qualified run used Agave 4.5.2 with the repository's existing SBF toolchain.
The script starts a fresh loopback validator, preloads two test programs and a synthetic claim
record, and funds disposable signers at genesis. Leave RPC ports 18961 and 18962, gossip port
18970, ports 18971 through 19030 and faucet port 19961 free. No wallet file or public RPC is needed.

The script waits for a finalized slot, then checks legacy history and both sponsored transaction versions. It compares the
planned size to the signed bytes and the fee quote to the recorded fee. It reads the confirmed
transaction, checks the log and CPI events and verifies the resulting accounts. Allow time for
the blockhash to expire. The script stops its own validator and removes its temporary ledger.

Missing v1 activation fails the default run. Use `pnpm smoke:transactions --allow-v0-only`
on an older validator to permit an explicit skip when the feature is inactive. An unknown
activation result or a failed v1 transaction still fails the run.

### Installed package

On Linux or macOS run `npm pack` followed by `pnpm test:package ./typehelm-cli-X.Y.Z.tgz`
using the filename from npm. The package test checks the exported files and guides, compiles
a fresh TypeScript consumer, runs v0 and v1 sizing, and exercises the starter projects.
The installs need the npm registry or a populated cache. Run this only with a trusted local archive.
