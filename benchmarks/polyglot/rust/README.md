# Rust conformance checks and eviction benchmark

From a repository checkout with stable Rust and Cargo, run the following in
`benchmarks/polyglot/rust/`. The package uses development dependencies only.
It needs the shared [JSON cases](../../../spec/conformance/) and the checked-in
[Node recording](../../real-world/results/03-head-to-head.json). No service,
Node installation or npm build is required for the Rust run.

```sh
cargo fetch --locked
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo bench --locked --bench eviction
```

After fetching, add `--offline` to the test and benchmark commands if desired.
The HTTP checks compare decoded query names, then values, as UTF-16 code
units. The shield checks replay each step with a fixed clock and random draw,
including XFetch equality, stale deadlines, soft purge and the resulting writes.

## Comparing the two runs

The [Node workload](../../real-world/03-head-to-head.bench.mjs) uses a 500-entry
cache and 60,000 requests. Every fourth key is a unique scan. The rest follow
Zipf (s = 1.0) over 5,000 items, starting at seed 123456789. Trace construction
is outside the timed loop. Tests compare each policy's exact hit count against
the Node recording. There is no timing threshold.

One Linux x86-64 run used rustc 1.100.1 and Node 24.24.0 in the same container.
Each measurement used one warm-up and the median of 11 fresh-cache runs.
The Node column reran only the eviction section with `MemoryCacheAdapter`.

| Policy | Hits in both runs | Hit rate | Rust median | Rust requests/s | Node median |
| --- | ---: | ---: | ---: | ---: | ---: |
| LRU | 26,315 | 43.86% | 0.873 ms | 68,744,271 | 8.75 ms |
| SIEVE | 31,332 | 52.22% | 1.923 ms | 31,193,138 | 5.05 ms |
| S3-FIFO | 31,976 | 53.29% | 1.805 ms | 33,235,473 | 12.42 ms |

Compare hit counts first. Timings vary by machine and measure different amounts
of work. Rust tracks borrowed keys and eviction metadata. The Node adapter
also handles cache envelopes and expiry. This workload finishes before entries
expire. It does not measure end-to-end request latency.
