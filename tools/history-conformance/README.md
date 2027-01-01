# Rust history reference

Run `pnpm history:conformance` at the repository root. Cargo uses the checked-in lockfile. The executable has no Node or RPC dependency. The Node test harness compares results across both implementations.

## Commands

From this directory, run `cargo build --release --locked`. Use the binary in `target/release` or the configured Cargo target directory. Preserve binary stdin and stdout when redirecting files.

| Arguments | Standard input | Standard output on success |
| --- | --- | --- |
| `identity` | One THID v1 key | Validated bytes |
| `record` | One THRC v1 frame | Validated bytes |
| `archive ROOT` | Raw or prefix-RLE THAR v1 | Canonical raw archive |
| `signed ROOT` | Same archive with supported signed transactions | Raw archive after signature checks |
| `indexed ROOT` | Little-endian u32 manifest length, compact manifest bytes and signed THAR | Raw archive after signature and position checks |
| `manifest` | Compact portable manifest v1 JSON | Normalized digest |
| `receipt` | Compact THRR v1 JSON | Checked historical commitment |
| `fixture COUNT` | None | Reproducible signed raw archive of up to 10,000 records |
| `pins COUNT WORKERS` | None | JSON lines with independent roots at ladder boundaries and the final count |

Supply the expected 64-character lower-case root from a separate trusted source. The archive reader accepts unindexed trees or an explicit identity index and caps both the input and reconstructed raw archive at 64 MiB. Each record may use up to 1 MiB and each transaction identifier up to 4,096 bytes. Metadata inputs are capped at 4 MiB.

The fixture seed is public. The generator signs synthetic messages and never submits them. The pins command uses bounded queues and an ordered Merkle frontier. It reads no generated archive files. See [interoperability](../../docs/historical-interoperability.md) for the limits of these checks.
