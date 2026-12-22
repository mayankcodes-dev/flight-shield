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
| Unbounded `Map` | 134 | CRASH (OOM) | crashed | exceeded 128 MiB | OOM | 393 ms |
| `MemoryCacheAdapter({ maxBytes: 16 MiB })` | 0 | SURVIVED | 65 entries (15.87 MiB) | 82.52 MiB | 133.79 MiB | 1,184.6 ms |

### 3. Fair Head-to-Head on Identical Infra (`03-head-to-head.bench.mjs`)

Same Node.js `v26.13.1`, same Redis 7.0 TCP server, same payload, 20-op warmup:

- `flight-shield` v3.5.0: **0 runtime deps** (`dist/index.js`: 42.1 KB, `dist/http.js`: 13.6 KB)
- `async-cache-dedupe` v3.4.0: 2 runtime deps
- `bentocache` v1.6.1: 6 runtime deps

| Scenario | `flight-shield` | `async-cache-dedupe` | `bentocache` |
| --- | ---: | ---: | ---: |
| Memory hot reads (20k ops) | 1,079,284 ops/s (p99 0.0026 ms) | 1,276,406 ops/s (p99 0.0019 ms) | 579,176 ops/s (p99 0.0057 ms) |
| Tiered L1 + Redis L2 (20k ops) | 1,117,980 ops/s (p99 0.0021 ms) | — (single-tier) | 669,174 ops/s (p99 0.0029 ms) |
| Single-tier Redis L2 (500 ops, TCP) | 4,352 ops/s (p99 0.3158 ms) | 4,711 ops/s (p99 0.3135 ms) | 4,440 ops/s (p99 0.289 ms) |
| Cold-miss herd (200 callers, 20 ms loader, Redis L2) | 1 DB call · 30.44 ms wall (p99 30.13 ms) | 1 DB call · 30.21 ms wall (p99 29.97 ms) | 1 DB call · 86.03 ms wall (p99 78.87 ms) |

### 4. Real PostgreSQL 18.7 N+1 Fan-Out (`04-postgres-nplus1.bench.mjs`)

500 fan-out lookups (250 unique IDs) against `bench_users` (500 rows), `pg.Pool max=10`:

| Strategy | SQL Queries | p50 | p95 | p99 | Wall |
| --- | ---: | ---: | ---: | ---: | ---: |
| Unbatched `SELECT` (N+1) | 500 | 59.88 ms | 83.88 ms | 85.22 ms | 108.66 ms |
| `BatchFlight` (`maxBatchSize: 50, maxConcurrent: 4`) | 10 | 4.35 ms | 4.91 ms | 4.95 ms | 7.17 ms |

**50× fewer SQL queries · 15.16× faster wall-clock · 17.2× lower p99 · 500/500 rows verified identical.**
