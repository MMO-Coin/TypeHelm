# TypeHelm observer

For chunk storage, run `pnpm history:examples:p3`. The [storage guide](../../docs/historical-storage.md) covers `--storage v3`, inspection, read-only audits and recovery.

`typehelm-observer` verifies a THAR archive against an independently trusted Merkle root. It can also check the archived transactions against finalized Solana blocks and resume after an interruption. It runs offline unless you specify RPC providers. It has no wallet, signing or transaction submission commands.

## Try the offline check

Run `pnpm history:examples` for the [signed integration example](../../docs/historical-verification.md). It exercises the history SDK and the four single-archive commands in a temporary directory. It needs no keys or RPC access. The shorter example below checks the binary format alone.

Use Node 22.13 or newer and the workspace's pnpm installation. From the repository root, run the following commands in PowerShell or Bash.

```sh
pnpm observer:build
pnpm observer --help
node -e 'const f=require("./packages/history/test/fixtures/archive-prefix-rle-v1.json"); require("node:fs").writeFileSync("sample.thar",Buffer.from(f.hex,"hex"),{flag:"wx"})'
pnpm observer verify-archive --config packages/observer/examples/golden.json --archive sample.thar
```

The sample contains one synthetic record. Its archive should verify. Its transaction bytes are a codec fixture and cannot establish a valid payment.

## Choose the inputs

Keep the configuration under operator control. [examples/golden.json](examples/golden.json) shows the required scope and THMR v1 root. Replace both with your own authenticated values. Taking the root from the same untrusted archive would let the publisher choose both sides of the comparison.

- Write slots and `root.leafCount` as decimal strings. The slot window includes `startSlot` and excludes `endSlotExclusive`.
- For a tree bound to a coverage manifest, set `manifestSha256` to the independently trusted lowercase SHA-256 digest of the exact file bytes. Pass `--manifest FILE` on every verification and resume. Whitespace changes the file digest.
- Optionally set `compression` to `"none"` or `"prefix-rle"` to require a specific codec. Both are accepted by default.
- Set `limits` to a subset of the [history limits](../history/README.md#check-input-sizes). For example, `"limits": {"maxBatchRecords": 50}` sets the record cap per commit. Use decimal strings for `maxArchiveBytes`, `maxDecodedArchiveBytes` and `maxArchiveRecords`. Set `maxExpansionRatio` to an integer from 1 to 64.
- Configuration files are limited to 1 MiB. The manifest and each RPC response must fit `limits.maxInFlightBytes`. The CLI rejects duplicate JSON keys.

## Verify and resume

```sh
pnpm observer verify-archive --config pin.json --archive history.thar
pnpm observer verify-history --config pin.json --archive history.thar --state scan.sqlite --max-batches 2
pnpm observer status --state scan.sqlite
pnpm observer resume --config pin.json --state scan.sqlite
```

`verify-archive` streams the file and checks the context, canonical ordering, decoded frames, count, root and EOF. It creates no database. A successful archive check says the supplied records match the pin. Coverage stays unknown without an accepted manifest.

`verify-history` saves each batch of decoded frames and its import checkpoint in a single SQLite transaction. If the process stops during import, rerun `verify-history` with the same archive, configuration and state file. The importer checks the saved prefix against the file before continuing at the next byte offset. It publishes the frames and initial observer state together after checking the footer, end of file and trusted root. Until then, `resume` has no verified snapshot to read.

Keep the state file private and allow disk space for the decoded frames, results and SQLite journal. After import, each verification batch saves its findings, counters and checkpoint together. The `results` table records the finding and operation ID for each zero-based archive ordinal. Join it to `frames` on `ordinal` for the original THRC bytes.

`--max-batches` counts newly committed verification batches after import. Omit it to run through the remaining records. `status` reads saved progress without contacting providers or rechecking the archive. `resume` uses the verified local copy. It checks the last committed batch again before advancing and never counts an exact replay twice. Supplying the archive again through `verify-history` also rechecks that file.

Use the same pin, provider settings, manifest and batch sizes for a resume. Pass `--expect-head` with a separately saved `operationId` to detect rollback, or `new` to require no committed batch. Local checksums detect corruption. They cannot authenticate a replacement database. If the evidence changes or you need another provider set, start a fresh state file. A completed run retains its previous findings.

## Check finalized evidence

```sh
pnpm observer verify-history --config pin.json --archive history.thar --state online.sqlite --rpc first=RPC_A --rpc second=RPC_B
pnpm observer resume --config pin.json --state online.sqlite --rpc first=RPC_A --rpc second=RPC_B
```

Set `RPC_A` and `RPC_B` in the environment to endpoints you trust. The CLI accepts up to four `GROUP=ENV_VAR` arguments. Use one group for related providers. Distinct origins alone cannot establish independence. The CLI refuses to count the same origin in different groups. Changing a URL changes the checkpoint context. The database stores a fingerprint of the settings and evidence labels. Keep secrets out of group and variable names.

The default minimum is two independent groups. Use `--min-sources` to require two, three or four groups. For example, to require all three operators, run

```sh
pnpm observer verify-history --config pin.json --archive history.thar --state three.sqlite --rpc first=RPC_A --rpc second=RPC_B --rpc third=RPC_C --min-sources 3
pnpm observer resume --config pin.json --state three.sqlite --rpc third=RPC_C --rpc first=RPC_A --rpc second=RPC_B --min-sources 3
```

Flag order can change on resume. Keep the threshold, groups, environment variable names and URLs the same. The observer checks each provider's findings again for the last committed batch. If a finding changed, even when the overall decision stayed the same, resume fails with `STALE_CHECKPOINT`. Existing H0.13 scans retain their original rules. Use a fresh state file to get the new provider reports.

The observer calls only `getGenesisHash`, `getSlot` and `getBlock`. It requests finalized blocks, caches the current slot and applies a 30-second timeout per request. When comparing providers, it can check the next slot within the window for proof of a skip. Endpoints must use HTTPS or loopback HTTP. Redirects are disabled. No live RPC is needed for the test suite.

If two groups agree and a third reports a conflicting block, transaction list or execution outcome, the record stays blocked. An unavailable block or an unreachable endpoint contributes no vote. Other groups can still meet the minimum. If all endpoints are unreachable the scan stops. Invalid blocks and network mismatches also stop the scan.

The strict history policy checks structure, identity, signature, inclusion, successful execution and independent source agreement. Without RPC evidence a nonempty offline scan reports blocked records, even when every signature validates. An unavailable block cannot prove an empty range. A completed scan describes the supplied archive. Check the separate coverage field before drawing conclusions about the slot window. Financial decisions remain with the application.

## Reconstruct a bundle

Run `pnpm history:examples:p2` for a [restart from a saved checkpoint](examples/reconstruction.ts) and a [comparison with conflicting evidence](examples/comparison.ts). The [reconstruction guide](../../docs/historical-reconstruction.md) shows how to keep the files and inspect the offline receipt.

Use `verify-manifest` to check a portable manifest against the exact file digest in your existing pin file.

```sh
pnpm observer verify-manifest --config pin.json --manifest manifest.json
```

For a [bundle](../history/README.md#transfer-several-archives-together), keep the trusted configuration outside the bundle directory. Use the same `schemaVersion`, `scope` and global `root` as for an archive. Add two independently trusted lowercase SHA-256 values.

| Field | What it identifies |
| --- | --- |
| `catalogDigest` | The exact bytes of `catalog.json` |
| `manifestDigest` | The normalized historical manifest, including the identities in any pages |

If you also supply `manifestSha256`, it must match the exact bytes of `manifest.json` or `indexes/index.json`. The optional `compression` setting applies to every part. Omit it for mixed codecs. The archive limits apply across the bundle. You can also set `reconstructionLimits` for metadata, receipt and page budgets.

```sh
pnpm observer verify-manifest --config trust.json --bundle ./bundle
pnpm observer verify-bundle --config trust.json --bundle ./bundle
pnpm observer reconstruct --config trust.json --bundle ./bundle --state work.sqlite --partitions 100 --max-batches 2
pnpm observer reconstruction-status --state work.sqlite
pnpm observer resume-reconstruction --config trust.json --bundle ./bundle --state work.sqlite
```

The first command checks the pinned catalog and manifest, including any pages. The second streams every archive part and checks the global root. Neither creates a database. A matching archive can still have missing records or lack execution evidence.

Start `reconstruct` with a new state file. The reconstruction database uses schema version 2. Keep version 1 databases for `verify-history`, `resume` and `status`. Choose 1 to 10,000 partitions before starting. The default is one. Use enough partitions for each checkpoint to fit `limits.maxCheckpointBytes`.

Here `--max-batches` counts new import and verification commits. The observer publishes the staged frames only after checking the complete bundle. Each verification batch then saves the partition findings and next archive ordinal together. On exit 4, or after an interruption, run `resume-reconstruction` with the original bundle and the same settings. The observer remembers the partition count. Pass a separately saved `operationId` as `--expect-head` to detect a changed state file. Protect the database and its SQLite journal. Local checksums alone cannot authenticate a replacement database.

`reconstruction-status` reads saved progress offline. It lists partitions with committed findings. During import, `importedRecords` counts staged frames. During verification, `retrievedRecords` counts records processed by the partitions. A finished offline run with nonempty history normally exits 3 because the strict policy still needs independent finalized evidence. An unknown manifest total permits archive reconstruction only and leaves `remainingRecords` at `null`.

For online verification, start a separate run with explicit providers. Bundle files cannot select endpoints.

```sh
pnpm observer reconstruct --config trust.json --bundle ./bundle --state online.sqlite --rpc first=RPC_A --rpc second=RPC_B
```

Repeat the RPC flags and any `--min-sources` setting on resume and when working with receipts from that database. Receipt commands use the settings to check the saved verification context. They replay local evidence without contacting the providers.

## Exchange reconstruction receipts

```sh
pnpm observer export-receipt --config trust.json --bundle ./bundle --state work.sqlite --observer west --output west.json
pnpm observer verify-receipt --config trust.json --bundle ./bundle --state work.sqlite --receipt east.json
pnpm observer compare --left west.json --right east.json
```

Export requires a finished run and an unused output path. A blocked run can still produce a useful receipt. Keep the exact bytes and choose a public observer label without credentials. The default label is `local`.

To verify another observer's receipt, supply your own trusted configuration, bundle metadata and finished database. The verifier replays the stored frames and authenticated partition findings. A `matched` result means the local replay agrees with the claim. Check `finding` as well. Matching incomplete or disputed findings still exit 3.

`compare` checks two unsigned claims offline. It reports scope, policy, manifest, coverage, evidence or root disagreements without claiming a specific conflicting position. A matching pair cannot establish the observers' independence or authorize a payment. For position-level inspection with the underlying evidence, use the [comparison SDK](../history/README.md#compare-independent-observers).

## Read the output

The executable writes a single JSON report to stdout on a successful command, including paused and blocked scans. It writes failures to stderr. Node may also print its SQLite experimental warning on stderr. For automation use `node packages/observer/dist/bin.js` directly. Record counts, ordinals and slots use decimal strings. `committedBatches` and `minIndependentSources` are JSON numbers.

An unknown total can coexist with known gaps. When `coverage.expectedRecords` is `null`, check `coverage.missingRecords` too. A positive count blocks a finished history scan even if `coverage.status` is `unknown`. The archive check still reports whether the supplied bytes match the pin. The `status` command exits successfully when it can read a saved report, including one marked `blocked`.

Online scans and `status` report `agreement.agreed`, `agreement.insufficient` and `agreement.disputed`. Provider availability counts are per record, so a block used for five records contributes five counts. A record can have several conflict reasons. To inspect the individual observations for disputed records, query the state file with SQLite.

```sql
SELECT ordinal, json_extract(finding, '$.result.sourceReport') AS report
FROM results
WHERE json_extract(finding, '$.result.sourceAgreement') = 'disputed'
ORDER BY ordinal;
```

| Exit | Meaning |
| --- | --- |
| 0 | Successful integrity check, status read, receipt export, verified run or matching verified claims |
| 1 | Integrity, checkpoint, RPC, storage or verification failure, or a comparison disagreement |
| 2 | Invalid command arguments or operator input |
| 3 | Blocked or incomplete findings, or insufficient comparison data |
| 4 | Scan paused at a durable batch boundary |
| 130 | Interrupted by a signal |

Comparison outcomes go to stdout even when the two claims disagree. Invalid input and runtime errors go to stderr.

Run `pnpm observer:lint` and `pnpm observer:test` from the repository root.
