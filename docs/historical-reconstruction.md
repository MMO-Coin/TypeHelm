# Reconstruct history as an independent observer

For chunk files, sharded catalogs or a complete read-only replay, follow the [storage and recovery guide](historical-storage.md).

Start with a trusted description of the history window and a copy of the [archive bundle](historical-formats.md). Each observer creates its own database. The publisher's database, private keys and verification results are unnecessary.

## Run the two examples

Use Node 22.13 or newer and a workspace checkout with dependencies installed. From the repository root, run `pnpm history:examples:p2`. Both examples use the same three signed fixture transactions and make no network requests.

* [Reconstruction](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/examples/reconstruction.ts) checks the original pin, builds a one-part bundle and pauses after two staged records. It resumes from the recorded head, exports an offline receipt and verifies it against local state. Expect `archiveIntegrity: "matched"`, `receipt: "matched"` and `finding: "incomplete"`. All three signatures are available. The strict policy still needs independent execution and inclusion evidence.
* [Comparison](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/examples/comparison.ts) simulates two agreeing readers per observer. A third observer sees conflicting execution evidence. The roots still match. Local replay identifies the dispute at position 1, the second record.

To inspect the files, run the following commands from the repository root. Choose a new directory. The example refuses to overwrite an existing one.

```sh
pnpm observer:build
node --experimental-strip-types packages/observer/examples/reconstruction.ts p2-demo
node packages/observer/dist/bin.js reconstruction-status --state p2-demo/work.sqlite
node packages/observer/dist/bin.js verify-receipt --config p2-demo/trust.json --bundle p2-demo/bundle --state p2-demo/work.sqlite --receipt p2-demo/offline.json
```

The last command exits 3 because the local evidence confirms an incomplete finding. Keep the original receipt bytes when sharing it.

## Check a bundle from someone else

Obtain the finalized scope, THMR root, normalized manifest digest and catalog digest through a channel you trust. Check who established the expected identities, which filters they used and what evidence supports any empty slots. A publisher can create a consistent bundle that omits history. Taking all the pins from that bundle would miss the omission.

Keep `trust.json` outside the bundle. The [observer configuration](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/observer/README.md#reconstruct-a-bundle) describes the fields. Choose local limits for stored bytes, decoded bytes, records and expansion ratio. Set the optional codec only if every part uses it. The example derives a catalog pin from local data after checking the pre-existing fixture root and manifest file pin.

```sh
pnpm observer verify-manifest --config trust.json --bundle bundle
pnpm observer verify-bundle --config trust.json --bundle bundle
pnpm observer reconstruct --config trust.json --bundle bundle --state west.sqlite --partitions 10 --max-batches 1 --expect-head new
pnpm observer reconstruction-status --state west.sqlite
```

The manifest check reads the index and authenticates the identities. The bundle check also validates all archive parts and the global root. Neither command creates an observer database. The third command starts a fresh database. Exit 4 means the observer reached a durable batch boundary. The batch allowance covers both import and verification.

## Resume after interruption

Save the last acknowledged `operationId` separately from the state file. In the command below, replace `SAVED_HEAD` with that value. If a crash happened between the database commit and your acknowledgement, inspect the new head and reconcile it with your own log before accepting it.

```sh
pnpm observer resume-reconstruction --config trust.json --bundle bundle --state west.sqlite --expect-head SAVED_HEAD
```

Keep the original bundle available. Preserve the database and SQLite journal together. Resume checks the saved prefix before trusting its offset. During import, `importedRecords` counts private staged frames. Publication requires the expected count, exact end of input and a matching rebuilt root. During verification, the observer commits each partition's findings and the next ordinal in the same transaction. A retry of a finished run preserves its commitment.

Use the original provider settings throughout a run. For independent finalized evidence, start a separate database and supply operator-selected RPC URLs through environment variables named `RPC_A` and `RPC_B`. Check that the two endpoints represent independent sources.

```sh
pnpm observer reconstruct --config trust.json --bundle bundle --state east.sqlite --rpc first=RPC_A --rpc second=RPC_B
pnpm observer export-receipt --config trust.json --bundle bundle --state east.sqlite --rpc first=RPC_A --rpc second=RPC_B --observer east --output east.json
```

Repeat the same flags on resume and receipt verification. Receipt commands check the provider binding and replay local evidence. They make no new RPC requests. For unknown totals the CLI supports offline archive reconstruction only.

## Compare the results

Run `pnpm observer compare --left east.json --right west.json` on two exported receipts. Then use `verify-receipt` with your own trusted inputs and finished database. The CLI comparison sees unsigned claims. Only local replay checks those claims against your frames and partition checkpoints. The [comparison SDK](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#compare-independent-observers) can locate differences when both sides supply evidence.

| Finding | What to do |
| --- | --- |
| `verified` | Check the scope and policy before using the result. Every expected position was ready under that policy. |
| `reconstructed` | Check the expected total and gaps. The available frames reproduce the root. |
| `incomplete` | Inspect blocked records and gather the missing evidence. |
| `disputed` | Retain both observations. A later clean retry leaves an existing dispute visible. |

An unknown total leaves `remainingRecords` at `null`. A verified empty suffix cannot establish the size of an earlier unknown window. See [coverage](historical-coverage.md) for missing intervals and [historical verification](historical-verification.md) for the per-record policy.

The host application controls business rules, entitlement calculations and any settlement decision. The observer reads history and writes local evidence. It has no signing or payment operation.
