# Store and recover historical evidence

Use `pnpm history:examples:p3` to rehearse a pause, restart and receipt audit in a temporary directory. The example has no RPC providers. It can establish archive integrity and must leave the evidence incomplete.

## Choose the layout before importing

Single-archive scans use SQLite v1. Bundle reconstruction defaults to SQLite v2. For a new bundle workflow, `--storage v3` writes canonical frames in a private directory beside the database. Every command on that state must select the same version. The observer checks the application ID and schema before opening a state file for work. It never upgrades an existing file in place.

The following commands assume a separately trusted configuration and the [bundle layout](historical-reconstruction.md). Run them with the installed observer or replace `typehelm-observer` with `node packages/observer/dist/bin.js` after `pnpm observer:build`.

```sh
typehelm-observer reconstruct --storage v3 --config trust.json --bundle bundle --state work.sqlite --max-batches 1
typehelm-observer storage-inspect --state work.sqlite --storage v3
typehelm-observer coverage-inspect --state work.sqlite --storage v3
typehelm-observer resume-reconstruction --storage v3 --config trust.json --bundle bundle --state work.sqlite
typehelm-observer export-receipt --storage v3 --config trust.json --bundle bundle --state work.sqlite --output receipt.json
typehelm-observer audit --storage v3 --config trust.json --bundle bundle --state work.sqlite --receipt receipt.json
```

Run these commands individually. Exit 4 means the requested pause took effect. Exit 3 means the evidence still blocks completion. With providers, repeat the same `--rpc GROUP=ENV_VAR` flags and minimum source count on resume, export and audit. Pass `--expect-head` with the operation ID you retained separately to detect an older state. Use `--catalog directory` consistently for a THCD catalog. THMD indexes live under `indexes/`. The observer uses a temporary SQLite index to check duplicate references.

## Bound concurrent reads

Reconstruction processes a single batch at a time by default. Use `--prefetch N` to overlap reads for independent slots. The observer divides `maxInFlightBytes` into N reservations. Each must fit `maxBatchBytes` and leave room for a response from each configured RPC provider. For example, two 4 MiB batches and two providers with 2 MiB responses each require at least 16 MiB in flight. Set `maxConcurrency` to at least N. The byte limit covers payloads. Allow extra RAM for parsed objects, SQLite and the runtime.

The SDK exposes `runOrderedPipeline` through `@typehelm/history/recovery`. Set `reservationBytes` to the maximum combined size of a job's input, scratch space and output. Preparation can run concurrently. Only ordered publication advances durable state. The optional retry budget applies to provider outages. A conflict stops publication. Pass the cancellation signal through to each underlying read.

## What a durable batch contains

The v3 observer writes one THF3 file per nonempty batch under `work.sqlite.chunks/`. Each file starts with the four magic bytes, a little-endian u64 first ordinal, a u32 frame count and one more u32 offset than there are frames. The offsets cover the entire payload. The file name is the lower-case SHA-256 digest of the complete file.

The writer syncs a temporary file, checks the bytes and renames it before publishing the index and checkpoint in one SQLite transaction. It also syncs the directory on platforms that support that operation. Windows skips the directory sync. Process termination tests cover rollback and orphan recovery. Power loss on a particular filesystem still needs a hardware test.

A reader checks the chunk digest, boundaries and ordinals before returning frames. On restart the writer checks the saved references before removing abandoned files under the write lock. Keep this directory private. Back up the database, any outstanding WAL and the chunks together while writers are stopped. Keep the source archives available for full replay. Old finding pages may remain in SQLite, so budget for growth and monitor the files.

`storage-inspect` sums file lengths, including WAL, shared memory and chunks. Filesystem allocation can differ. This command checks referenced lengths. Use `audit` for a complete bundle and receipt replay. `qualify` takes the same arguments as `audit` plus `--records N`. It checks the exact trusted count and requires locally verified evidence before reporting `verified-dataset`. This result describes one dataset. The [hardware campaign](historical-scale.md) also measures interruption and cold reads.

## Resume from an immutable prefix

The SDK defaults to checking the original prefix. For immutable sources and committed storage, a host can retain a seal separately from its working directory. Take it immediately after a trusted import checkpoint. Keep the same limits and choose a positive window no larger than `maxBatchRecords`.

```ts
import { importHistoricalArchive, sealImportWindow } from "@typehelm/history/reconstruction"

const paused = await importHistoricalArchive(source, root, options, store, { maxBatches: 1 })
const seal = await sealImportWindow(store, paused.checkpoint.digest, 1, options.limits)
// Persist the seal in the host's trusted checkpoint store before restarting.
const result = await importHistoricalArchive(source, root, options, store, { immutableWindow: seal })
```

This mode checks the saved head and the selected trailing ordinals, seeks to the recorded byte offset and rechecks the new suffix before publication. A changed record before the window can escape this scan if the host breaks the immutability promise. Omit the seal for mutable or untrusted storage. The CLI uses the full path.

For archive-only global reconstruction, pass an independently retained `resume` checkpoint and `immutableArchive: true` to `reconstructGlobalMerkle`. Partition evidence and receipt verification still require replay. A checksum stored alongside an untrusted archive cannot establish the trust needed for either shortcut.
