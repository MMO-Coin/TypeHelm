# MMO Liquidity with the public SDK

P4.2 runs the offline MMO integration against a fresh `@typehelm/cli` archive. An application can use the same adapter with the package installed. The adapter lives in `scripts/mmo-adapter.ts` in the TypeHelm repository. It has no dependency on the compiler checkout, the test suite or a private SDK module.

## Check the package without the private application

Use Node 24 on Linux or WSL with the locked dependencies installed, including LiteSVM and the proof peer. From the repository root, run the following commands.

```sh
pnpm build
pnpm check:adoption-baseline
pnpm test:mmo-sdk
pnpm qualify:mmo-sdk
```

The last command runs npm pack offline with lifecycle scripts disabled. It extracts the archive into a temporary project's `node_modules`, links the installed dependencies and typechecks the consumer there. This tests the archive and its declarations without downloading packages. The smoke test checks a frozen operation ID, competing SQLite workers, the Token-2022 vault policy and the public runtime imports. It needs no private application files or RPC credentials.

## Where the integration gets its dependencies

| Package entry | Responsibility |
| --- | --- |
| `@typehelm/cli/execution` | Operation identity, transaction and proof coordination, protected handoff and historical evidence |
| `@typehelm/cli/execution/node` | SQLite persistence, ownership and keeper polling |
| `@typehelm/cli/transactions` and `@typehelm/cli/proofs` | Transaction decoding and proof inspection |
| `@typehelm/cli/compute` | Budget planning, liquidity discovery, transfer fees and vault extension validation |
| `@typehelm/cli/testing` | Program harness and local bank connection for offline tests |
| `@typehelm/cli/package.json` | Package version and CLI metadata |

Open a keeper store once per worker, pass it and the worker ID to `createMmoAdapter`, then close the store on shutdown. The adapter reserves the operation before execution and releases ownership when the call finishes. The application supplies the operation, fee policy, approval callback and effects verifier. A protected handoff also needs a relay and separate permit store. The example scheduler expects an isolated queue.

## Replay a trusted application snapshot

The private check needs a built 0.55.0 reference checkout, the strict SBF toolchain and a populated Cargo cache for the locked offline reference build.

```sh
export NO_DNA=1
export TYPEHELM_MMO_ROOT=/path/to/private-application
export TYPEHELM_MMO_BASELINE=/path/to/built-reference
pnpm qualify:mmo-sdk --private
```

The reference bank uses the original 0.55.0 application imports. The two candidate copies resolve the packed SDK through its public exports. The runner adapts the reviewed fixture imports in those copies, keeps the compiler version assertions and supplies public program addresses to the linker. A missing or duplicate import marker stops qualification. Each bank uses its own LiteSVM connection.

The [shadow comparison](mmo-execution.md) checks instruction order, signer roles and balance changes for refunds and rebates. The [workload comparison](mmo-workloads.md) checks the compiler outputs, application assertions and per-action results for v0 and v1. Check the input digest when comparing reports. The [P4.1 reference](production-adoption.md) stays immutable.

The runner uses disposable copies and leaves deployed programs alone. The runner qualifies a separate [v0 lookup route](execution-lookup-tables.md) through the coordinator. Setup and protected bundles retain their original dispatch. The oracle refresh uses the [isolated policy](transaction-instruction-policy.md). Both v0 and v1 must complete it through the coordinator with exactly one instruction. A passing run makes no claim about a live wallet, relay or RPC provider.

## Bind an economic operation

P4.3 gives the wallet, keeper and recovery worker one way to identify a payment. For example, a Match refund belongs to the book, order and order nonce. The owner in the authenticated order remains the beneficiary even if a keeper pays the network fee.

Use `bindBusinessOperation(input, prior?)` from `@typehelm/cli/execution`. It returns an immutable copy of the economic fields and their original `op:v1:` ID. Supply the prior binding when reopening a known request. A different beneficiary conflicts even though it has the same digest. A changed scope, nonce or program identifies another obligation and cannot replace a saved request. The journal still binds a specific approved execution and its transaction settings.

| Action | Scope and subject | Economic nonce |
| --- | --- | --- |
| Buy or sell | Market and saved trade intent | Trade nonce |
| Deposit or withdrawal | Pool and position | Request nonce |
| Match refund or rebate | Book and order | Order nonce for the settlement |
| Opening claim or opening refund | Sale and receipt | Opening boundary |
| Fee settlement | Market or sale and fee ledger | Settlement sequence |
| Treasury sale | Treasury and approved sale | Authorization generation |
| Proof claim | Market and claim record | Checkpoint sequence |
| Oracle refresh | Market and guard | Authenticated refresh boundary |

The MMO application owns the mapping in `integration/typehelm-operation.mjs` and resolves beneficiaries in `integration/typehelm-effects.mjs`. Derive the record from trusted state. Check the actual instruction destinations, amounts and resulting effects separately. For requests without an on-chain nonce, allocate a request ID and nonce once at the application boundary. Call `submissionIntents(db, sdk).bind(requestId, record)` before execution. Keep the request ID with the application decision. A retry calls `reopen(requestId)` and checks the saved binding against trusted inputs. The separate `typehelm_intents` table stores canonical decimal nonces and no signed transactions.

Run `pnpm test:operation-binding` for identity, conflict and restart tests. The private qualification also runs the application mapping tests against the packed SDK. The offline driver creates synthetic requests for new fixture actions. An interrupted rebate reopens its saved intent. Negative simulations use an isolated journal and cannot authorize a payment. The comparison checks exact traces between compilers within each run and reports changes in input and trace digests across runs.

Clients need the same authoritative records and a shared execution store to coordinate. A local database cannot prevent a separate device from bypassing it. Before enabling dispatch for an existing market, follow the [legacy journal migration guide](execution-data-migration.md). The import keeps the original history and puts previously submitted operations on hold.
