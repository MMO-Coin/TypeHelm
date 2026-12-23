# Transaction architecture

TypeHelm's generated client builds Solana v0 transactions. An application can also take the generated instructions
and assemble a transaction itself. The [client guide](client.md) covers optional fee estimates, swap planning and delivery.
This page describes the generated client and its v0 regression tests.
The [compatibility inventory](transaction-compatibility.md) lists the other places that build or read transactions.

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

## Generated client paths

| Call | What happens |
| --- | --- |
| `sendInstructions` | Fetch a recent blockhash and its expiry, create a v0 message, attach the payer signer and append the supplied instructions. Kit collects the signatures, sends and confirms. The default commitment is `confirmed`. The caller can supply a commitment and abort signal. Success returns Kit's `Signature`. |
| `simulate` | Compile v0 with a payer address and unsigned signature slots. Send base64 to `simulateTransaction` with `sigVerify: false` and `replaceRecentBlockhash: true`. Return the error, logs and units consumed. Only expose return bytes when the returning program matches this client. |
| `views` | Build the read instruction, simulate it and decode the return value. A successful view leaves chain state unchanged. |
| `watchEvents` | Ignore failed log notifications. Yield log events with the transaction signature. When an RPC is supplied and the program invoked itself, fetch JSON by signature with `maxSupportedTransactionVersion: 0` to recover CPI events. |
| `eventsOf` | Read logs and match inner instructions to the program using the transaction's account keys. Without those keys only log events can be attributed. |

Passing a bare address for a signer can be useful while building or simulating instructions. Sending requires
a signing source for every required address. The helpers have no wallet capability negotiation, version selection,
automatic lookup table selection or retry in a different format.

## Size, fees and identity

For [Solana v0](https://solana.com/developers/docs/core/transactions/transaction-structure), the transaction must fit
in 1,232 bytes including the signature count, signatures and message. Each Ed25519 signature occupies 64 bytes.
The first signature belongs to the payer and serves as the transaction ID. TypeHelm uses that value for confirmation,
lookups and event correlation.

An extra signer can cost more than 64 bytes. In the [counter fixtures](https://github.com/MMO-Coin/TypeHelm/blob/main/test/fixtures/transactions/v0.json),
adding a separate payer adds a 32-byte account key and a 64-byte signature slot. The resulting 96-byte increase
applies to this account list. In other cases the extra key might already be present. Measure the serialized
transaction, including any compute budget instructions.

The generated helper preserves the caller's budget instructions. It does not estimate a priority fee or split an
oversized batch. Simulation reports execution units, which do not establish the final fee. IDL publishing has its
own planner and can split a large metadata update across several transactions.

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
pnpm exec vitest run test/client/transaction-v0-baseline.test.ts
```

For execution tests use a host with the LiteSVM native binding and the repository's SBF toolchain. Build the CLI
first because the parallel test starts separate CLI processes. The Anchor integration cases also need
`anchor_zerocopy.so` and `anchor_vault.so` in `test/anchor-twins/target/deploy/`. Check the skipped count.

```sh
pnpm build
pnpm exec tsc -p tsconfig.test.json
pnpm exec vitest run test/client test/cli/testing.test.ts test/cli/testing-stake.test.ts --maxWorkers=2
```

If a wire fixture fails, compare the decoded header, keys and instructions before changing the fixture. Verify any
intentional byte change against an independently assembled Kit v0 message. Keep the prior v0 contract visible
during review. These tests exercise local v0 behavior only. They do not establish support for another transaction
version, a different signing scheme, a hardware wallet or a particular cluster.
