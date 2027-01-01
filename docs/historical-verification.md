# Verify historical transactions

For long runs, start with the [capacity checks](historical-scale.md) and choose a [storage layout](historical-storage.md) before importing a bundle.

Use [`@typehelm/history`](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md) to check records inside an application. Use [`typehelm-observer`](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/README.md) to check an archive from a terminal and save results in SQLite. Both packages are private to this workspace. They run off chain and require no wallet.

## Run the signed example

Use a source checkout with the workspace dependencies installed. The example uses Node 22.13 or newer for SQLite and TypeScript support. Run this command at the repository root.

```sh
pnpm history:examples
```

The command builds both packages, runs the example in a temporary directory and removes that directory afterward. It uses three pre-signed synthetic transactions and makes no network requests. The output shows three different questions about the same records.

| Check | Expected result | What you learned |
| --- | --- | --- |
| Archive and manifest | `archiveIntegrity: "matched"` and `coverage: "complete"` | The three frames match the pinned root and fill the expected positions in this window. |
| SDK with three agreeing readers | Legacy, v0 and v1 are all `ready` | Each record satisfies the default policy under the simulated trust configuration. |
| SDK with one dissenting reader | Position 1 is `disputed` and `blocked` | A conflicting execution outcome blocks the v0 record even though two readers report success. |
| CLI without RPC | Three valid signatures, three blocked records, zero new commits on replay | The archive and signatures alone cannot establish finalized inclusion and execution. |

Read the example in this order.

1. [archive.ts](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/examples/archive.ts) reads a [synthetic finalized block](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/examples/signed-block.json), preserves each transaction's original index and builds a manifest with ordered identity keys. It checks the manifest bytes against a [fixed pin](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/examples/pin.json), writes a compressed archive, verifies the restored records and checks a proof for leaf 1.
2. [providers.ts](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/examples/providers.ts) reuses the complete observation set across the three records in the slot. It runs the strict policy twice with different execution evidence. The readers share a fixture. Real deployments must establish who operates each source and where it gets its data.
3. [run.ts](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/examples/run.ts) invokes the built CLI in separate processes. It pauses after two records, checks the saved operation ID, resumes at the last committed batch and confirms that a second resume adds no rows.

## Inspect the files

To keep the output, choose a **new directory**. The runner refuses to overwrite an existing directory. These commands run from the repository root.

```sh
pnpm observer:build
node --experimental-strip-types packages/observer/examples/run.ts history-demo
pnpm observer verify-archive --config history-demo/pin.json --manifest history-demo/manifest.json --archive history-demo/history.thar
pnpm observer status --state history-demo/state.sqlite
```

The saved state should report `blocked` and `nextIndex: "3"`. The status command returns exit code 0 when it reads the report successfully. A completed history scan with blocked records returns 3. A pause at a commit boundary returns 4. Scripts should handle both results explicitly. See [all exit codes](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/README.md#read-the-output).

Open the saved database read-only. This query shows which records committed together and why they stayed blocked.

```sql
SELECT ordinal, operation_id,
       json_extract(finding, '$.position.position') AS manifest_position,
       json_extract(finding, '$.result.signature') AS signature,
       json_extract(finding, '$.result.sourceAgreement') AS agreement,
       json_extract(finding, '$.result.dependency') AS dependency
FROM results
ORDER BY ordinal;
```

The archive ordinal counts supplied frames. The manifest position counts expected records. They happen to agree in this example. A missing range can move the next known position far beyond its archive ordinal. An unresolved range can prevent position assignment altogether. See [tracking coverage](historical-coverage.md) for the distinction between availability, verification and dependency status.

## Connect your own data

For a history window split across several archives, follow the [independent reconstruction guide](historical-reconstruction.md). Check the [format reference](historical-formats.md) before choosing the file and manifest digests to trust.

**Choose the trust inputs first.** Obtain the genesis hash, program ID, finalized slot window, filter and ordering versions, tree ID and expected root from a trusted source. For a manifest-bound tree, authenticate the exact manifest bytes separately. Keep the pinned configuration outside the publisher's control. The demonstration pin only applies to the bundled fixtures.

**Preserve original evidence.** Replace the fixture adapters with [read-only RPC readers](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#read-finalized-blocks). Retain signed bytes and original transaction indexes before filtering. The example assumes instruction zero invokes the program. Your filter must determine the actual instruction path. Inner calls and events require an independently authenticated identity index. A failed transaction can still have verified inclusion.

**Decide how to handle gaps.** A timeout, an unfinalized slot and a proven skip have different meanings. Keep unavailable history unresolved. Only positive evidence can establish a verified empty block. An unknown total can still contain known missing records. Require explicit complete coverage if your application needs the full window.

**Group related readers.** Assign the same group to endpoints that share a provider or upstream source. The SDK accepts up to eight readers and the CLI up to four. The default threshold is two independent groups. Inspect the per-source findings before retrying a dispute. Keep credentials out of source labels, group names and logs.

**Bound the work.** The small example materializes three records. For large imports use [streaming archive reconstruction](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#write-and-verify-a-history-archive) with a private staging area and atomic commit. Cap transport responses, decoded bytes, batches, concurrency and storage. The CLI keeps frames, findings and a SQLite journal on disk. See the [measured workloads](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/BENCHMARKS.md) before sizing a deployment.

**Resume the same snapshot.** Persist findings and the checkpoint in one transaction. Reopen at `cursor.replayFrom` inclusive. Save the last operation ID separately if rollback detection matters. Changing providers, policy, manifest, threshold or batch boundaries requires a fresh scan. The [checkpoint contract](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#storage-contract) describes duplicate and stale writes.

## Decide what to do with a result

| Finding | Application action |
| --- | --- |
| `sourceAgreement: "insufficient"` | Check lag, provider availability and group assignments. Collect the missing evidence before relying on the record. |
| `sourceAgreement: "disputed"` | Preserve the individual findings. Investigate the conflicting block, transaction or execution evidence. |
| `STALE_CHECKPOINT` | Check the retained head and original inputs. Preserve the old state if a different snapshot needs a fresh scan. |
| `ARCHIVE_INTEGRITY_MISMATCH` | Discard staged output and confirm the trusted root, context and archive bytes. |
| `LIMIT_EXCEEDED` | Identify the exceeded limit. Split the workload or change the host budget only after checking the input size. |
| `dependency: "ready"` | The record satisfies the selected verification policy. Check coverage and application rules separately. |

The application owns scheduling, observer governance, financial dependencies and settlement. A signature, coverage bitmap, Merkle proof or ready result cannot authorize a payment.

Run `pnpm history:audit` to repeat the package checks. The [P0 verification audit](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/P0-AUDIT.md) lists the evidence for each milestone and the remaining limitations.
