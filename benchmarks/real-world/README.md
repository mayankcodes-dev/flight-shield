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

## Measured Results (Node.js `v26.13.1`, `x64-win32`)

### 1. Real PostgreSQL 18.7 + Redis 7.0 + HTTP Spike, `softPurge` Cliff & Chaos (`01-postgres-redis-chaos.bench.mjs`)

- **Database:** PostgreSQL 18.7 (`pg.Pool max=10`, `acquireTimeout=200ms`, `pg_sleep(20ms)`)
- **Redis:** Redis 7.0 (WSL TCP) behind a live killable TCP chaos proxy

**Phase A — 120-caller cold/hot spike:**

| Strategy | DB queries | Failures | p50 | p95 | p99 | Wall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Unguarded Postgres | 120 | 75 (62.5%) | 293.91 ms | 311.07 ms | 311.96 ms | 328.74 ms |
| `SingleFlight` | 1 | 0 (0%) | 53.61 ms | 57.07 ms | 57.38 ms | 65.95 ms |
| `TieredCacheAdapter` (warm L1+Redis) | 0 | 0 (0%) | 25.97 ms | 29.82 ms | 30.18 ms | 36.91 ms |

**Phase B — Cache invalidation cliff (4 invalidations in 3.2s, 40 VUs):**

| Strategy | DB queries | Throughput | Errors | Overall p99 |
| --- | ---: | ---: | ---: | ---: |
| `redis.del()` | 160 | 3,830.3 req/s | 0% | 49.48 ms |
| `shield.softPurge()` | 4 | 5,995.3 req/s | 0% | 17.88 ms |

**Phase C — Live Redis TCP killed mid-traffic (1.0s–2.6s outage, 25 VUs):**

| Strategy | Requests | HTTP 5xx Errors | Error Rate | Overall p99 |
| --- | ---: | ---: | ---: | ---: |
| Naive Redis | 23,669 | 11,916 | 50.34% | 12.28 ms |
| `flight-shield` (`TieredCacheAdapter` + `onCacheError`) | 26,825 | 0 | 0% | 11.12 ms |

### 2. Memory OOM Survival (`02-oom-survival.bench.mjs`)

1,000 unique non-deduplicable 250 KiB JSON payloads (244.14 MiB cumulative) ingested under `--max-old-space-size=128`:

| Cache | Exit Code | Outcome | Retained | Peak Heap | Peak RSS | Time |
| --- | ---: | --- | --- | ---: | ---: | ---: |
| Unbounded `Map` | 134 | CRASH (OOM) | crashed | exceeded 128 MiB | OOM | 354 ms |
| `MemoryCacheAdapter({ maxBytes: 16 MiB })` | 0 | SURVIVED | 65 entries (15.87 MiB) | 84.67 MiB | 127.8 MiB | 454.2 ms |

*(Down from `1,184.6 ms` before replacing `JSON.stringify` sizing with recursive walking + runtime-safe `Buffer.byteLength` — **2.61× faster** with zero dependencies and zero Node imports.)*

### 3. Fair Head-to-Head on Identical Infra (`03-head-to-head.bench.mjs`)

Same Node.js `v26.13.1`, same Redis 7.0 TCP server, same payload, 20-op warmup:

- `flight-shield` v3.5.0: **0 runtime deps** (`dist/index.js`: 46.9 KB, `dist/http.js`: 13.8 KB)
- `async-cache-dedupe` v3.4.0: 2 runtime deps
- `bentocache` v1.6.1: 6 runtime deps

| Scenario | `flight-shield` | `async-cache-dedupe` | `bentocache` |
| --- | ---: | ---: | ---: |
| Memory hot reads (20k ops) | 819,817 ops/s (p99 0.0035 ms) | 722,016 ops/s (p99 0.0043 ms) | 460,515 ops/s (p99 0.0081 ms) |
| Tiered L1 + Redis L2 (20k ops) | 1,898,326 ops/s (p99 0.0016 ms) | — (single-tier) | 411,573 ops/s (p99 0.0086 ms) |
| Single-tier Redis L2 (500 ops, TCP) | 4,585 ops/s (p99 0.3404 ms) | 4,632 ops/s (p99 0.2951 ms) | 4,784 ops/s (p99 0.2805 ms) |
| Cold-miss herd (200 callers, 20 ms loader, Redis L2) | 1 DB call · 42.73 ms wall (p99 42.15 ms) | 1 DB call · 36.35 ms wall (p99 36.15 ms) | 1 DB call · 72.59 ms wall (p99 65.93 ms) |

*(Up from `1,117,980 ops/s` on Tiered L1 + Redis L2 before adding the synchronous L1/fresh-hit fast path — **1.70× faster**, and **4.61× faster** than `bentocache`.)*

### 4. Real PostgreSQL 18.7 N+1 Fan-Out (`04-postgres-nplus1.bench.mjs`)

500 fan-out lookups (250 unique IDs) against `bench_users` (500 rows), `pg.Pool max=10`:

| Strategy | SQL Queries | p50 | p95 | p99 | Wall |
| --- | ---: | ---: | ---: | ---: | ---: |
| Unbatched `SELECT` (N+1) | 500 | 59.88 ms | 83.88 ms | 85.22 ms | 108.66 ms |
| `BatchFlight` (`maxBatchSize: 50, maxConcurrent: 4`) | 10 | 4.35 ms | 4.91 ms | 4.95 ms | 7.17 ms |

**50× fewer SQL queries · 15.16× faster wall-clock · 17.2× lower p99 · 500/500 rows verified identical.**
