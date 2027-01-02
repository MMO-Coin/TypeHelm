# Use transaction v1

Generated clients default to v0. Select v1 explicitly when you need more wire space or want
to specify a total priority fee. Rebuild the generated client before passing transaction options.
See the [client example](transaction-architecture.md#selecting-a-transaction-version) and
[qualification results](transaction-compatibility.md#qualification-results).

## Choose the format

| TypeHelm policy | v0 | v1 |
| --- | --- | --- |
| Maximum signed wire size | 1,232 bytes | 4,096 bytes |
| Addresses | Static keys or address lookup tables | Static keys only |
| Resource settings | Compute Budget instructions | Message configuration |
| Bid | `microLamportsPerCU` | `priorityFeeLamports` for the transaction |

Both paths use a recent blockhash. TypeHelm caps each at 64 accounts, 12 signatures,
64 instructions and 1,400,000 compute units. A wallet or RPC can impose a smaller byte limit.
Pass a lower `maxWireBytes` to enforce an application limit. A v1 request with a lookup table,
a Compute Budget instruction or a per-CU bid fails validation.

For manual v1 construction, provide `computeUnitLimit` and `loadedAccountsDataSizeLimit`.
The loaded data limit covers account data in bytes, up to 64 MiB. The optional heap request
ranges from 32 to 256 KiB in 1 KiB steps. The [planner](transaction-planning.md) derives
the compute and loaded data limits by simulation.

## Check the endpoint and signers

```ts
import { inspectTransactionCapabilities } from "@typehelm/cli/transactions";

const report = await inspectTransactionCapabilities(rpc, { version: 1, expectedGenesisHash });
console.log(report.sdk, report.cluster, report.rpc);
```

Pin the expected genesis hash in trusted configuration. The cluster check reads the finalized
activation account. A missing or pending feature blocks v1. A malformed account leaves support
unknown. A successful simulation establishes only that the endpoint handled that simulation.

Track evidence for each operation separately. `RpcCapabilityEvidence` binds the exact `rpc` object,
`genesisHash`, numeric `version`, `operations` and an optional `maxWireBytes`. Record
`operations.submit` and `operations.confirm` as true only after testing both on that endpoint.
Refresh evidence when the endpoint or provider changes. Generated sends require both flags
before signing. Direct callers should check both before prompting as in the planning guide.

For a wallet adapter, supply its address, Wallet Standard `features` and
`operation: "signTransaction"` in the `wallets` array. The signing method must advertise numeric
version 1. When several parties sign, verify partial signing independently and set
`partialSigning: true` for each external signer that supports it. A send-only wallet cannot
participate. Local Kit keypair signers sign directly. TypeHelm never switches versions on failure.

## Read a signed transaction

```ts
import { readTransaction } from "@typehelm/cli/transactions";

const tx = await readTransaction(rpc, signature, { expectedGenesisHash, commitment: "confirmed" });
if (tx && tx.meta && tx.err === null) {
  console.log(tx.version, tx.signerAddresses, tx.instructions);
}
```

The reader requests base64 and accepts legacy, v0 and v1 by default. Set
`maxSupportedTransactionVersion: 0` for legacy and v0 only. Reading history does not require
current feature activation. The reader matches the payer signature and verifies every signature.
A null response means the RPC supplied no transaction at this commitment. With null metadata,
the execution result is unknown.

`decodeTransaction` parses wire bytes offline. Supply the loaded addresses for v0 lookups.
Signature verification belongs to `readTransaction`. Logs, inner instructions, loaded addresses
and execution results depend on the RPC. Use `client.eventsOf(tx)` for attributed events and
`watchEvents` with transaction options for live CPI history.
