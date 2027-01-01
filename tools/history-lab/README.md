# Coverage and compression experiments

Build the history package with `pnpm history:build` at the repository root. In this directory run `npm ci`, `npm test` and `npm run bench`. The native binding may require a local C++ toolchain. The optional Zstd experiment runs only when Node exposes the codec and its window limits.

The test suite transfers a single 16-bit segment between native and WASM Roaring. The adapter checks container counts, offsets, run bounds, cardinality and the final segment boundary before deserializing. It rejects multi-container input. The SDK continues to use its own coverage representations.

Run `node bench/matrix.mjs 24 128` to compare the three backends on a million positions with 25% fragmented gaps. The first argument is a zero-based [coverage matrix](../../docs/historical-scale.md) index. The second is an RSS ceiling in MiB. Either argument accepts `all` for an extended run. Each backend runs in a fresh process.

The microbenchmark reports elapsed milliseconds across 50 rounds, process RSS and the change in Node's external memory counter. The external counter covers more than the WASM heap. Timings include validation on portable decode. Use the [audit](../../packages/history/P3-AUDIT.md) to compare the measured workload before deciding whether an adapter is worth shipping.
