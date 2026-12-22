# Real-World Benchmarks (`flight-shield` v3.5.0)

Isolated benchmark suite verifying `flight-shield` against **real PostgreSQL 18.7 (TCP)**, **real Redis 7.0 (TCP)**, **real HTTP sockets**, **V8 `--max-old-space-size=128` OOM limits**, and **fair head-to-head competitors** (`async-cache-dedupe` v3.4.0, `bentocache` v1.6.1). Dependencies live strictly in this folder's `package.json` — root `flight-shield` remains **0 runtime dependencies**.

![flight-shield real PostgreSQL + Redis 7 spike and chaos benchmark](./results/stampede-chaos-chart.svg)

## Reproducing Locally

```sh
npm run build                        # build root dist/ bundles first
cd benchmarks/real-world
npm install                          # isolated deps (pg, ioredis, embedded-postgres, etc.)

# Option A: Zero-Docker (auto-starts embedded-postgres + local/WSL Redis 7)
npm run bench:all

# Option B: Pinned Docker Compose + optional k6 load generator
docker compose up -d
DATABASE_URL=postgresql://bench:benchpassword@127.0.0.1:5432/flight_shield_bench \
REDIS_URL=redis://127.0.0.1:6379 \
npm run bench:all
```

Raw JSON outputs live in [`./results/`](./results/):
- [`01-postgres-redis-chaos.json`](./results/01-postgres-redis-chaos.json)
- [`02-oom-survival.json`](./results/02-oom-survival.json)
- [`03-head-to-head.json`](./results/03-head-to-head.json)
- [`04-postgres-nplus1.json`](./results/04-postgres-nplus1.json)
- [`stampede-chaos-chart.svg`](./results/stampede-chaos-chart.svg)

## Measured Results (Node.js `v26.13.1`, `x64-win32`, latest JSON outputs)

### 1. Real PostgreSQL 18.7 + Redis 7.0 + HTTP Spike, `softPurge` Cliff & Chaos (`01-postgres-redis-chaos.bench.mjs`)

- **Database:** PostgreSQL 18.7 (`pg.Pool max=10`, `acquireTimeout=200ms`, `pg_sleep(20ms)`)
- **Redis:** Redis 7.0 (WSL TCP) behind a live killable TCP chaos proxy

**Phase A — 120-caller cold/hot spike:**

| Strategy | DB queries | Failures | p50 | p95 | p99 | Wall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Unguarded Postgres | 120 | 120 (100%) | 806.92 ms | 813.35 ms | 815.31 ms | 859.65 ms |
| `SingleFlight` | 1 | 0 (0%) | 306.90 ms | 321.19 ms | 321.78 ms | 338.60 ms |
| `TieredCacheAdapter` (warm L1 SIEVE + Redis) | 0 | 0 (0%) | 109.52 ms | 146.11 ms | 146.44 ms | 161.89 ms |

**Phase B — Cache invalidation cliff (4 invalidations in 3.2s, 40 VUs):**

| Strategy | DB queries | Throughput | Errors | Overall p99 |
| --- | ---: | ---: | ---: | ---: |
| `redis.del()` | 160 | 1,621.3 req/s | 0.31% | 152.91 ms |
| `shield.softPurge()` | 4 | 2,152.2 req/s | 0% | 43.38 ms |

**Phase C — Live Redis TCP killed mid-traffic (1.0s–2.6s outage, 25 VUs):**

| Strategy | Requests | HTTP 5xx Errors | Error Rate | Overall p99 |
| --- | ---: | ---: | ---: | ---: |
| Naive Redis | 9,680 | 4,653 | 48.07% | 23.25 ms |
| `flight-shield` (`TieredCacheAdapter` + `onCacheError` + `circuitBreaker`) | 8,898 | 0 | 0% | 78.32 ms |

**Phase D — 10 L1-misses during Redis outage (`circuitBreaker` fail-fast):**

| Strategy | Total | p50 | p99 |
| --- | ---: | ---: | ---: |
| Without `circuitBreaker` | 29.00 ms | 0.044 ms | 26.371 ms |
| With `circuitBreaker` (`threshold: 2`) | 4.31 ms | 0.009 ms | 3.681 ms |

*(**6.7× faster** total outage miss handling · **7.16× lower p99**.)*

### 2. Memory OOM Survival (`02-oom-survival.bench.mjs`)

1,000 unique non-deduplicable 250 KiB JSON payloads (244.14 MiB cumulative) ingested under `--max-old-space-size=128`:

| Cache | Exit Code | Outcome | Retained | Peak Heap | Peak RSS | Time |
| --- | ---: | --- | --- | ---: | ---: | ---: |
| Unbounded `Map` | 134 | CRASH (OOM) | crashed | exceeded 128 MiB | OOM | 704.4 ms |
| `MemoryCacheAdapter({ maxBytes: 16 MiB })` | 0 | SURVIVED | 65 entries (15.87 MiB) | 84.50 MiB | 120.56 MiB | 947.2 ms |

*(Cache overhead dropped from ~822 ms to ~49 ms in isolated `MemoryCacheAdapter.set()` profiling via runtime-safe `globalThis.Buffer.byteLength`, `Object.getPrototypeOf === Object.prototype`, `for..in` zero-array walking, lazy `WeakSet`, and O(1) `minExpiresAt` expiry skipping — with zero `node:*` imports. Earlier low-load run on this branch completed in `460.9 ms` vs `326.8 ms` OOM crash.)*

### 3. Fair Head-to-Head on Identical Infra (`03-head-to-head.bench.mjs`)

Same Node.js `v26.13.1`, same Redis 7.0 TCP server, same payload, 20-op warmup:

- `flight-shield` v3.5.0: **0 runtime deps** (`dist/index.js`: 63.2 KB, `dist/http.js`: 15.3 KB)
- `async-cache-dedupe` v3.4.0: 2 runtime deps
- `bentocache` v1.6.1: 6 runtime deps

| Scenario | `flight-shield` (LRU) | `flight-shield` (SIEVE NSDI'24) | `async-cache-dedupe` | `bentocache` |
| --- | ---: | ---: | ---: | ---: |
| Memory hot reads (20k ops) | 552,688 ops/s (p99 0.0128 ms) | **1,315,028 ops/s (p99 0.0011 ms)** | 364,576 ops/s (p99 0.0211 ms) | 211,943 ops/s (p99 0.0149 ms) |
| Tiered L1 + Redis L2 (20k ops) | 937,462 ops/s (p99 0.0027 ms) | **1,227,672 ops/s (p99 0.0027 ms)** | — (single-tier) | 192,894 ops/s (p99 0.0274 ms) |
| Single-tier Redis L2 (500 ops, TCP) | 3,509 ops/s (p99 0.6354 ms) | — | 3,895 ops/s (p99 0.555 ms) | 3,283 ops/s (p99 0.672 ms) |
| Cold-miss herd (200 callers, 20 ms loader, Redis L2) | 1 DB call · 38.58 ms wall (p99 37.84 ms) | — | 1 DB call · 28.36 ms wall (p99 27.29 ms) | 1 DB call · 146.51 ms wall (p99 136.65 ms) |

**Eviction Hit Ratio — Zipfian (`s=1.0`) + 25% one-hit-wonder bot scan (`cap=500`, `60,000` ops):**

| Policy | Hits | Hit Ratio | Wall |
| --- | ---: | ---: | ---: |
| `lru` (default) | 26,315 | 43.86% | 54.99 ms |
| `sieve` (USENIX NSDI 2024) | 31,332 | 52.22% | **22.89 ms** |
| `s3-fifo` (ACM SOSP 2023) | **31,976** | **53.29%** | 43.88 ms |

*(**S3-FIFO: +9.43 pp higher hit ratio** than LRU = +21.5% more cache hits · **SIEVE: +8.36 pp hit ratio and 2.40× faster wall-clock**.)*

### 4. Real PostgreSQL 18.7 N+1 Fan-Out (`04-postgres-nplus1.bench.mjs`)

500 fan-out lookups (250 unique IDs) against `bench_users` (500 rows), `pg.Pool max=10`:

| Strategy | SQL Queries | Rows Fetched | `pg_stat` Scans Δ | p50 | p95 | p99 | Wall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Unbatched `SELECT` (N+1) | 500 | 500 | 0 | 177.44 ms | 375.35 ms | 389.42 ms | 421.82 ms |
| `BatchFlight` (default, `maxBatchSize: 50, maxConcurrent: 4`) | 10 | 500 | 269 | 12.46 ms | 24.01 ms | 24.20 ms | 31.10 ms |
| `BatchFlight` (`coalesceInFlight: true`, `maxBatchSize: 50, maxConcurrent: 4`) | **5** | **250** | **138** | **11.96 ms** | **13.77 ms** | **13.79 ms** | **15.22 ms** |

**100× fewer SQL queries (vs 50× default) · 27.72× faster wall-clock · 28.2× lower p99 · 2× fewer DB rows & table scans · 500/500 rows verified identical.**
