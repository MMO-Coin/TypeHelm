# Rehearse an MMO refund migration

Run this exercise before switching writers. It uses fresh keys, a temporary SQLite journal and a local bank. The commands have no production switch. They never open an existing wallet or recovery store.

## Run the portable exercise

Use Node 24 and the locked dependencies. From the TypeHelm repository root run

```sh
pnpm build
pnpm test:mmo-adoption
pnpm qualify:mmo-adoption
pnpm qualify:mmo-rollback
```

The portable exercise signs v0 and v1 transactions and runs the SDK coordinator against a modeled refund. It tests the writer handoff and recovery logic. Use the LiteSVM exercise below to compare the compiled Match program with the legacy implementation.

## Run against an isolated MMO build

On Linux or WSL, prepare a trusted, disposable copy of the MMO source with its local integration modules and the TypeHelm SBF toolchain. The commands load JavaScript from that directory. Keep secrets and live journals out of the copy. Use a fresh directory with no existing `.scratch`. From the built TypeHelm checkout run

```sh
export MMO_COPY=/absolute/path/to/disposable/mmo
node --input-type=module -e 'import {build} from "./scripts/qualify-mmo.ts"; build(process.env.MMO_COPY, process.cwd(), "0.61.0", undefined, true)'
node scripts/qualify-mmo-adoption.ts --mmo-root "$MMO_COPY"
node scripts/qualify-mmo-rollback.ts --mmo-root "$MMO_COPY"
```

The build links fresh program addresses and compiles nine programs. The rehearsal checks source hashes, linked addresses, build manifests, binary hashes and normalized IDL layouts. The P4.12 pins live in `test/fixtures/adoption/migration-scenarios.json`. They cover the five layout changes already recorded for the MMO workload and include simfee. The earlier compatibility fixtures keep their original values.

The private exercise uses the MMO confirmation writer, migration reader and refund verifier. The legacy implementation and SDK run on separate copies of the same LiteSVM bank. The harness controls RPC visibility, finality and fees. A passing run shows local agreement for these refunds. It cannot establish public cluster support or authorize a live cutover.

## Check the inventory and transfer ownership

Each run backs up committed SQLite state, including WAL entries, then converts the copy to a standalone snapshot. The reader checks the scope, revision and checksum. Three orders share one book.

| Legacy record | Required outcome |
| --- | --- |
| Finalized refund | Verify the historical transaction and its economic effects. Keep the operation closed. |
| Submitted refund with unavailable history | Retain the signature and hold the operation for reconciliation. |
| Missed request with no dispatch | Review the original binding and request fresh approval once. |

A single local control database coordinates both writers for the reviewed operation. The review pins the snapshot, inventory, installation, migration report, beneficiary, authority and exact integer generation. The exercise checks the inventory again after pausing the writers. Any changed source, disputed binding or unmapped record stops activation.

| Mode | Who can send |
| --- | --- |
| `legacy` | The existing writer, subject to prior dispatches |
| `shadow` | The legacy writer on a reference fork. SDK comparison is read-only. |
| `disabled` | Neither writer. Publish the reviewed holds here. |
| `candidate` | The isolated SDK coordinator |
| `adopted` | The SDK coordinator after explicit selection in the exercise |
| `reconcile-only` | Neither writer. Read existing evidence and verify effects. |

A mode change invalidates earlier writer tickets. Dispatch consumes the operation before handing it to the coordinator. A second connection cannot switch modes during that call. Both writers must use the gate for this guarantee to hold.

Expect four results across the two transaction versions. Each reports one approval, one send, one unresolved hold and matching economics. The comparison includes recipient credit, book debit, remaining principal, sponsor funding and payer fee. The CLI prints counts and disposes of its temporary test banks and journals. See [rollback](mmo-rollback.md) for the failure cases.
