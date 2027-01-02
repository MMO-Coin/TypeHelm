# Check historical data across implementations

Run `pnpm history:conformance` from the repository root with Node, pnpm and Rust installed. The Rust executable reads bytes directly. Its tests use the same versioned fixtures as the TypeScript suite. The cross-language runner checks raw and prefix-RLE input, odd leaf counts, a page boundary and deliberately changed messages.

## What the comparison covers

The Rust reader checks THID and THRC v1 boundaries and ordering. In signed mode it checks legacy, v0 and v1 transaction envelopes and verifies Ed25519 signatures with ed25519-dalek. Opaque identifiers remain available to the structural reader. The archive command verifies the supplied THMR root before writing a raw THAR archive. The fixture command independently generates signed transactions, canonical bytes and a raw archive. TypeScript reads that output and compares it with its own bytes.

The reference archive reader handles unindexed THMR trees and signed archives bound to a compact identity manifest. The test includes a sparse subset of 67 indexed identities, which crosses the 64-field digest boundary. Paged manifest imports, evidence policy decisions and provider agreement remain in TypeScript. The metadata commands separately recompute a normalized portable manifest digest and check receipt commitments and checksums. Anyone can generate a checksum. Keep trusted pins outside the archive and replay evidence before relying on a receipt.

## Optional encodings

Use `encodeAdaptiveArchive` from `@typehelm/history/recovery` for an array that fits a single batch. It measures the actual THAR frame lengths including the codec fields and chooses raw output on ties or excessive expansion. Existing streaming writers keep their defaults. The same records, positions and tree context give the same Merkle root. Changing storage bytes can change file and catalog digests.

The experimental THZT envelope wraps a complete archive. The four magic bytes precede version 1, codec 1, little-endian u32 compressed and decoded lengths, a 32-byte SHA-256 of the decoded archive and the compressed payload. The host supplies a Zstd adapter and limits for input, output, expansion and decoder window. The reader checks sizes before calling the adapter and compares the exact output length and digest afterwards. The adapter must enforce limits during decoding. Always verify the resulting THAR against the original trusted root.

The [Roaring and Zstd lab](https://github.com/MMO-Coin/TypeHelm/blob/main/tools/history-lab/README.md) uses a separate npm installation. Neither package enters the history SDK or observer dependency graph. See the [Rust command reference](https://github.com/MMO-Coin/TypeHelm/blob/main/tools/history-conformance/README.md) for input limits and examples.
