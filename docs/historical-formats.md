# Historical formats and compatibility

The [interoperability guide](historical-interoperability.md) covers the Rust reader and optional THZT transport. [Observer storage](historical-storage.md) describes the private THF3 chunk layout.

Use the [history SDK](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md) to encode and read these formats. Keep the original bytes for any object pinned by file digest. Reformatting JSON can invalidate a pin even when a parser returns the same fields.

## Bundle layout

| Relative path | Contents |
| --- | --- |
| `catalog.json` | [Archive catalog](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/schemas/v1/archive-catalog.json) with the global root, scope, manifest reference and ordered part descriptors |
| `manifest.json` | [Inline coverage manifest](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/schemas/v1/manifest.json) |
| `indexes/index.json` | [Paged index](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/schemas/v1/manifest-index.json) used instead of an inline manifest |
| `indexes/<digest>.json` | Content-addressed [directory nodes and identity pages](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/schemas/v1/manifest-page.json) |
| `archives/part-000001.thar` | First THAR part. Subsequent part names increment the six-digit number. |

Write the catalog last. Keep credentials, operator configuration, checkpoints and SQLite state outside the bundle. The local reader generates paths from part numbers and digests. It rejects symbolic links and junctions.

## Which value to pin

| Value | What it binds |
| --- | --- |
| `manifestSha256` | Exact bytes of the inline manifest or top-level index |
| `manifestDigest` | Normalized scope, ranges, blocks and ordered identities. Equivalent inline and paged views share this value. |
| `catalogDigest` | Exact catalog bytes, including part boundaries, codecs and lengths |
| Part `digest` | THMR root in that part's footer |
| `expectedRoot` in the SDK, `root` in the CLI | Global THMR context, tree ID, leaf count and hash |

An archive ordinal counts records that arrived. A historical position counts expected identities. If the only records are at positions 3 and 9, their archive ordinals are 0 and 1. Each part starts its local ordinal at zero. Global reconstruction streams the original frames in order across all parts. It preserves gaps and computes the root from individual leaves.

## Binary records and archives

THID v1 identifies a transaction and instruction within a finalized block. It retains the transaction version, identifier scheme and bytes. THRC v1 stores a length-prefixed identity and original transaction bytes, then a presence flag and optional length-prefixed execution metadata. Absent metadata and an empty metadata field have different encodings. Use the [canonical vectors](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/test/fixtures/canonical-record-v1.json) for compatibility checks.

THAR v1 uses little-endian integer fields. The first ten bytes contain the four ASCII bytes `THAR`, archive version, codec, THRC version, THMR version and a two-byte context length. The context follows. Each frame starts with a four-byte decoded length.

* Codec 0 stores a raw THRC frame.
* Codec 1 stores a four-byte common-prefix length, a four-byte stored length and the suffix payload. The prefix uses at most 256 bytes of the previous frame. The decoder checks the expansion limit and canonical prefix-RLE encoding.

A zero frame length starts the 44-byte footer. It includes the zero marker, an eight-byte leaf count and the 32-byte root hash. The reader checks EOF. Compare the [raw](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/test/fixtures/archive-v1.json) and [compressed](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/test/fixtures/archive-prefix-rle-v1.json) fixtures. Recompression changes the transport bytes while preserving THRC and THMR.

THMR v1 binds the tree ID, finalized scope and manifest digest when present. A leaf commits to its ordinal, historical position when available and frame digest. The final root binds the context, leaf count and tree hash. A proof covers one leaf under a pinned root. It cannot establish that the supplied history window was complete.

## Recovery state

| State | How to resume |
| --- | --- |
| [Stream checkpoint](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/README.md#resume-after-a-crash) | Reopen the source at the saved verification boundary and check the committed batch. |
| [Import checkpoint](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/schemas/v1/import-checkpoint.json) | Keep staged frames with the head. Check the part, offsets, preceding compression prefix and both Merkle frontiers. |
| [Partition checkpoints](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/schemas/v1/checkpoint.json) | Retain both P1 slots per partition and authenticate the ordered head snapshot when reopening the coordinator. |
| Global Merkle frontier | Save the exact bytes from `onCheckpoint` and protect the digest independently. Pass both to `reconstructGlobalMerkle` on resume. |
| Observer SQLite | Use `resume` for a version 1 scan and `resume-reconstruction` for a version 2 database. Start a new database to change workflows. |

The database version and archive schema version evolve separately. The observer rejects a database opened under the wrong workflow. It leaves the original scan available for its own reader.

## Receipts

A [v1 receipt](https://github.com/MMO-Coin/TypeHelm/blob/main/packages/history/schemas/v1/reconstruction-receipt.json) contains the observer and evidence references, manifest and catalog pins, policy, summary and a checkpoint reference. Large counters use decimal strings in JSON. An unknown expected or remaining count uses `null`. The default receipt limit is 256 KiB.

`commitmentDigest` covers the historical result, policy and manifest. `digest` also binds the observer label, evidence reference, catalog and checkpoint through the receipt body. Two observers can agree on the result while producing different receipt bytes. Neither digest authenticates the observer. See [reconstruction and comparison](historical-reconstruction.md) for local replay.
