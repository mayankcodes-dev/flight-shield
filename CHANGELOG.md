# Changelog

All notable changes to `flight-shield` are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

---

## [3.5.0] — Unreleased

> **Note:** Prepared on `main` ahead of npm publishing. Do not tag/release until ready.

### Added

- **Universal zero-dep HTTP wrapper `flight-shield/http` ([#25](https://github.com/mayankcodes-dev/flight-shield/issues/25), closes [#9](https://github.com/mayankcodes-dev/flight-shield/issues/9)):**
  - Added tree-shakeable `./http` subpath export with `typesVersions` parity (`publint` + `@arethetypeswrong/cli` green across `node10`, `node16` ESM/CJS, and `bundler`).
  - Exported `withWebShield` (Next.js App Router, Cloudflare Workers, Bun.serve, Deno.serve), `withHonoShield`, `withExpressShield`, `withFastifyShield`, `createHttpShield`, and `defaultHttpKey`.
  - Caches JSON-serializable response snapshots (UTF-8 / chunked base64, null-body safe for `204`/`304`/`HEAD`) compatible with `MemoryCacheAdapter`, `createRedisAdapter`, and `TieredCacheAdapter`, preventing `Body already read` errors under concurrent coalescing.
  - Bypasses non-`GET`/`HEAD` requests, skips non-2xx and `Cache-Control: no-store` / `private` responses by default, strips `set-cookie`/`set-cookie2`, emits `X-Cache: FRESH | STALE | MISS` (plus opt-in `debugHeaders`), auto-wires `request.signal` / disconnect abort and `ExecutionContext.waitUntil`, and fails open via `onCacheError`.
- **`MemoryCacheAdapter` byte-budget LRU eviction ([#15](https://github.com/mayankcodes-dev/flight-shield/issues/15)):**
  - Added optional `maxBytes` and `sizeOf` options (`MemoryCacheAdapterOptions<T>`), `readonly maxBytes`, and `get byteSize()`.
  - Uses a zero-allocation UTF-8 / JSON size estimator by default, purges expired entries before evicting live LRU entries, and safely skips single entries exceeding `maxBytes` (removing any stale previous entry for that key).
- **`TieredCacheAdapter<T>` ([#22](https://github.com/mayankcodes-dev/flight-shield/issues/22)):**
  - Composable L1 + L2 `CacheAdapter<T>` with `l1TtlCapMs` capping, non-extending L2->L1 backfill (`staleExpiry - Date.now()`), dual-tier `set`/`delete`/`softPurge`, and optional `onL2Error` fail-open fallback.
- **`softTimeoutMs` stale-fallback race ([#23](https://github.com/mayankcodes-dev/flight-shield/issues/23)):**
  - Added `softTimeoutMs` to `ShieldOptions<T>` so stale reads wait up to a soft latency budget for a coalesced refresh before falling back immediately to stale data (including when the refresh fails within the budget), while preserving `waitUntil`, `onBackgroundError`, and caller `signal` isolation.
- **Built-in observability counters ([#21](https://github.com/mayankcodes-dev/flight-shield/issues/21)):**
  - Added `getStats()` and `resetStats()` on `SingleFlight` (`SingleFlightStats`) and `StampedeShield` (`ShieldStats`).
- **Batch concurrency cap ([#16](https://github.com/mayankcodes-dev/flight-shield/issues/16), [#20](https://github.com/mayankcodes-dev/flight-shield/pull/20), thanks [@Tejaa11](https://github.com/Tejaa11)):**
  - Added `maxConcurrentBatches` FIFO semaphore on `BatchFlight`.
- **Research-backed eviction, adaptive batching & fail-fast resilience:**
  - Added pluggable `evictionPolicy: 'lru' | 'sieve' | 's3-fifo'` on `MemoryCacheAdapter` — implementing **SIEVE** (Zhang et al., USENIX NSDI 2024) and **S3-FIFO** (Yang et al., ACM SOSP 2023) with O(1) `minExpiresAt` lazy-expiry skipping and zero `Map` mutation on hits.
  - Added optional `circuitBreaker: { failureThreshold, cooldownMs }` and `isL2CircuitOpen` on `TieredCacheAdapter` (fail-fast degradation with a single half-open probe, *The Tail at Scale*, CACM 2013) plus synchronous L1 hit fast paths.
  - Added optional `coalesceInFlight` (in-flight key deduplication across already-flushed batches) and `targetLatencyMs` / `effectiveMaxBatchSize` (**Clipper** AIMD adaptive batch sizing, Crankshaw et al., USENIX NSDI 2017) on `BatchFlight`.
  - Added runtime-safe `globalThis.Buffer.byteLength` UTF-8 sizing (pure-JS fallback retained for Edge/Workers; zero `node:*` imports), lazy `WeakSet` allocation in byte estimation and `serializeKey()` primitive fast paths, and plain-path fast canonicalization in `flight-shield/http`.
  - Documented all 7 researched CS papers (distinguishing implemented/compliant, partial, and benchmarked-only W-TinyLFU) and exact RFC 9111 / WHATWG standards compliance across `README.md`, `AGENTS.md`, and `llms.txt`.

### Fixed

- **`withExpressShield` / `withFastifyShield` closed-response guards (closes [#46](https://github.com/mayankcodes-dev/flight-shield/issues/46)):** Neither wrapper writes headers or a body once the response has ended or the client has disconnected, including on methods that bypass the cache. `withFastifyShield` now resolves with `undefined` on a disconnect instead of rejecting with `AbortError`.
- **`flight-shield/http` security & edge-case fixes ([#37](https://github.com/mayankcodes-dev/flight-shield/pull/37), closes [#29](https://github.com/mayankcodes-dev/flight-shield/issues/29)):** Skip caching responses with `Vary: *`, `Vary: Authorization`, or `Vary: Cookie`; guard `withHonoShield()` against re-caching untouched or stale `c.res`; fall back cleanly on malformed URLs in `canonicalizeUrl()`.
- **`StampedeShield.softPurge()` TOCTOU race ([#37](https://github.com/mayankcodes-dev/flight-shield/pull/37), closes [#30](https://github.com/mayankcodes-dev/flight-shield/issues/30)):** Track ref-counted `purgeEpoch` + `writeSeq` across both `loadAndStore()` and `softPurge()` so an in-flight `softPurge()` awaiting `cache.get()` never overwrites a newer fresh write with stale pre-purge data.
- **`MemoryCacheAdapter` exception safety & `Map`/`Set` sizing ([#37](https://github.com/mayankcodes-dev/flight-shield/pull/37), closes [#31](https://github.com/mayankcodes-dev/flight-shield/issues/31)):** Measure entry bytes before deleting any previous entry on overwrite; recursively measure `Map`/`Set` bytes with cycle detection instead of collapsing them to `'{}'` (2 bytes).
- **`serializeKey()` collision fix ([#37](https://github.com/mayankcodes-dev/flight-shield/pull/37), closes [#32](https://github.com/mayankcodes-dev/flight-shield/issues/32)):** Add deterministic type-tagged serialization for `URL`, `URLSearchParams` (order-independent), and `ArrayBuffer`.

### Universal Runtime CI, Benchmarks & Examples

- **Real-world benchmark suite (`benchmarks/real-world/`):** Added 4 real-infrastructure benchmarks with measured results and SVG visualization (`stampede-chaos-chart.svg`): (1) real PostgreSQL 18.7 + Redis 7.0 + HTTP spike, `redis.del()` vs `softPurge()` cliff, and live TCP chaos outage (`0%` vs `50.34%` HTTP 5xx), (2) V8 `--max-old-space-size=128` OOM survival (`MemoryCacheAdapter` survives vs unbounded `Map` exit 134), (3) fair head-to-head vs `async-cache-dedupe` v3.4.0 and `bentocache` v1.6.1 on identical infra, and (4) real PostgreSQL 18.7 N+1 fan-out (`500 -> 10` queries, `15.16x` faster wall-clock). Includes optional Docker Compose + `k6` configuration.

- **Multi-runtime verification (part of [#8](https://github.com/mayankcodes-dev/flight-shield/issues/8)):** Added `scripts/check-universal.mjs` (zero Node-only builtin imports in `dist/*.js`/`dist/*.cjs`), `scripts/runtime-smoke.mjs` (pure Web-API + numeric-timer edge mode smoke suite runnable on Node, Bun, and Deno), and `test/integration/universal-runtime.test.ts`. *(Bun/Deno workflow jobs for `.github/workflows/ci.yml` await a token with `workflow` scope.)*
- **Capped-pool contention benchmark ([#17](https://github.com/mayankcodes-dev/flight-shield/issues/17)):** Added `benchmarks/pool-contention.bench.mjs` (`npm run bench:pool`) comparing unguarded pool calls, `SingleFlight`, `StampedeShield` SWR + `softPurge`, and `TieredCacheAdapter` (L1 + Redis L2) under a 200-caller burst against a 10-connection pool.
- **Examples:** Added `examples/05-http-server-redis.mjs` and `examples/06-tiered-cache-and-stats.mjs`.

---

## [3.4.5] — 2026-12-18

### Added

- **`BatchFlight` lifecycle helpers ([#12](https://github.com/mayankcodes-dev/flight-shield/pull/12), closes [#7](https://github.com/mayankcodes-dev/flight-shield/issues/7), thanks [@Divyanshgupta2580](https://github.com/Divyanshgupta2580)):**
  - Exposed `readonly pendingCount` getter returning the number of deduplicated keys currently queued in the active batch window.
  - Promoted `flush()` to a public method so callers can drain the pending batch window immediately without waiting for `maxWindowMs`.
  - Added `clear(reason?)` to cancel queued batch timers and reject pending callers cleanly during graceful shutdown, returning the number of cleared keys.

### Documentation

- **Prometheus metrics recipe ([#11](https://github.com/mayankcodes-dev/flight-shield/pull/11), closes [#10](https://github.com/mayankcodes-dev/flight-shield/issues/10), thanks [@Tejaa11](https://github.com/Tejaa11)):** Documented a complete `prom-client` observability recipe in `README.md` tracking `StampedeShield.getOrSetWithMeta()` cache hits/stale hits/misses, background XFetch/SWR revalidations, `cacheError` fallbacks, and shared `SingleFlight` caller counts.
- **Testing & contribution guide updates ([#18](https://github.com/mayankcodes-dev/flight-shield/pull/18)):** Updated `README.md`, `CONTRIBUTING.md`, `AGENTS.md`, and `.github/pull_request_template.md` for `test:unit`, `test:integration`, `test:coverage`, and PR verification requirements.

### Testing & CI

- **Structured Vitest unit & integration framework ([#18](https://github.com/mayankcodes-dev/flight-shield/pull/18)):**
  - Configured separate `unit` (`test/unit/*.test.ts`) and `integration` (`test/integration/*.test.ts`) Vitest projects in `vitest.config.ts` with `@vitest/coverage-v8` thresholds across all modules.
  - Added per-module unit suites covering `utils`, `serializer`, `singleflight`, `shield`, `redis`, `batch`, and barrel exports, plus integration suites for loopback `node:http` + `fetch`, stateful TTL Redis adapters (`node-redis`, `ioredis`, Upstash), cross-primitive `BatchFlight` + `StampedeShield`, and built ESM/CJS exports + runnable examples + clean timer exit.
  - Added `typecheck`, `test:unit`, `test:integration`, and `test:coverage` scripts and enforced them across Node.js 20, 22, and 24 in `.github/workflows/ci.yml` and `.github/workflows/release.yml`.

### Maintenance

- Updated `actions/checkout` from v5 to v7 ([#1](https://github.com/mayankcodes-dev/flight-shield/pull/1)), `actions/setup-node` from v6 to v7 ([#13](https://github.com/mayankcodes-dev/flight-shield/pull/13)), `vitest` from `5.1.0` to `5.1.2` ([#3](https://github.com/mayankcodes-dev/flight-shield/pull/3)), and `@types/node` from `26.6.6` to `26.6.11` ([#6](https://github.com/mayankcodes-dev/flight-shield/pull/6)), and added `.github/dependabot.yml` ignore/grouping rules.

---

## [3.4.4] — 2026-12-04

### Documentation

- Updated `README.md` for npm and GitHub with a clean Helmet-style header (logo + heading, intro summary, and Quick start) without badge stickers, moving the `Map` comparison notes into the `Reference` section.

---

## [3.4.3] — 2026-12-04

### Added

- **Zero-dependency `createRedisAdapter(client, options?)`:** Structural adapter supporting `node-redis` v4/v5, `ioredis` (auto-detected), and Upstash Redis (`mode: 'upstash'`), with optional key `prefix`, custom serializers, and automatic `pxMs` (`ttlMs + staleTtlMs`) TTL handling.
- **Fail-open `onCacheError` on `StampedeShield`:** When `onCacheError(error, op, key)` is provided on `getOrSet()`, `getOrSetWithMeta()`, or `softPurge()`, cache read errors fall back to `loader` (coalesced through `SingleFlight`) and cache write/delete errors report cleanly without crashing requests.
- **`StampedeShield.getOrSetWithMeta()`:** Returns `{ value, status, revalidated, shared, coalescedCount, cacheError }` for cache hit/stale/miss observability and telemetry.
- **Per-caller `signal` in `FlightOptions<T>`:** Passing `req.signal` (or any `AbortSignal`) rejects only that caller on cancellation while allowing shared `SingleFlight` / `StampedeShield` upstream work and background SWR refreshes to finish for remaining callers.

### Documentation & Tooling

- Simplified the README "Why not a 10-line `Map`?" callout, updated quickstart/reference examples to use `createRedisAdapter`, removed the Socket badge from the README header, added `examples/04-redis-fail-open-and-meta.mjs`, and upgraded `.github/workflows/codeql.yml` to `github/codeql-action@v4`.

### Tests

- Added regression and unit tests for `createRedisAdapter`, `onCacheError`, `getOrSetWithMeta()`, and per-caller `signal` across `test/redis.test.ts`, `test/shield.test.ts`, and `test/singleflight.test.ts`. Total: **82 tests**.

---

## [3.4.2] — 2026-12-04

### Fixed

- **Isolated default `SingleFlight` per `StampedeShield` instance:** Separate `StampedeShield` instances no longer share `defaultSingleFlight` implicitly, preventing cross-domain data collisions when different shields look up identical keys concurrently.
- **`softPurge(key)` stale-write & background-refresh ABA race:** `softPurge` now bumps an active per-key purge epoch and evicts the active flight (`singleFlight.forget`), preventing slow pre-mutation loaders from writing stale data back as fresh, while tracking background refreshes via promise identity to avoid ABA cleanup races.
- **`SingleFlight` & `BatchFlight` timeout, abort, and event-loop fixes:** Replaced uncancelled `AbortSignal.timeout()` timers with `.unref()`'d timers cleared cleanly on settlement/abort, skipped invoking `fn` when `SingleFlight` is aborted synchronously before microtask execution, converted synchronous `wrap({ keyFn })` errors into rejected Promises, pre-serialized `BatchFlight.loadMany` keys before enqueueing to prevent partial-batch leaks, and kept `BatchFlight`'s active window timer ref'd while keys are queued so CLI/top-level-await scripts do not exit before flushing.
- **Public `.d.ts` IntelliSense & helper cleanup:** Extracted shared internal helpers into `src/utils.ts` and replaced internal bug-note prefixes in exported JSDoc blocks with user-facing documentation.

### Repository, Security & Examples

- Added GitHub Actions CI matrix across Node.js 20, 22, and 24 (`.github/workflows/ci.yml`), CodeQL static analysis (`.github/workflows/codeql.yml`), and Dependabot configuration (`.github/dependabot.yml`).
- Added structured GitHub bug report / feature request issue forms and pull request template (`.github/ISSUE_TEMPLATE/*`, `.github/pull_request_template.md`).
- Added runnable end-to-end scripts in `examples/` and comparison / "Why not a 10-line Map?" documentation and badges in `README.md`.

### Tests

- Added 9 new regression tests covering cross-`StampedeShield` isolation, `softPurge` stale-write & ABA protection, `SingleFlight` sync-abort/window-timeout/`wrap` errors, and `BatchFlight` `timeoutMs`, `keySerializer` validation, and active-window event-loop retention. Total: **72 tests**.

---

## [3.4.1] — 2026-11-29

### Documentation & Tooling

- Reorganized `README.md` into an understated Helmet-style layout with inline heading logo, concise `Quick start` and `Configuration` sections, and expanded `<details>` carets under `Reference` (including lifecycle/SWR state tables, framework recipes, XFetch tuning, and FAQ).
- Updated `SECURITY.md` with version support tiers, coordinated advisory disclosure timeline, and key-isolation / `clone` security boundaries.
- Added JSDoc documentation across exported types, classes, and methods (`SingleFlight`, `StampedeShield`, `MemoryCacheAdapter`, `BatchFlight`, `FlightOptions`, `FlightResult`, `BatchOptions`) so generated `.d.ts` / `.d.cts` files surface full IDE and coding-agent contracts.
- Fixed duplicate `ttlMs` property in `llms.txt` and expanded full exported TypeScript contracts and guardrails.
- Added GitHub community/governance files (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`) and included `assets/logo.svg` in the published npm tarball (`files`).
- Updated benchmark documentation with measured `node --expose-gc` mitata results (`9,000` -> `44` upstream calls, `-31.4%` burst heap allocation).

---

## [3.4.0] — 2026-11-25

### Added

- **`waitUntil` option on `StampedeShield.getOrSet()`**
  Passes the background SWR refresh promise to the platform's `waitUntil` hook
  (Vercel, Cloudflare Workers, Next.js App Router). Without this, serverless
  runtimes kill the in-flight refresh the moment the HTTP response is sent.
  ```ts
  shield.getOrSet(key, loader, { waitUntil: ctx.waitUntil.bind(ctx) });
  ```

- **`shouldCache` predicate on `StampedeShield.getOrSet()`**
  Return `false` to skip writing a result to the cache without affecting what
  the caller receives. Prevents cache-penetration attacks where bots request
  invalid keys that always miss, filling the cache with `null` entries.
  ```ts
  shield.getOrSet(key, loader, { shouldCache: (val) => val !== null });
  ```

- **Dynamic `ttlMs` on `StampedeShield.getOrSet()`**
  `ttlMs` now accepts `number | ((value: T) => number)`. Use the function form
  to assign different cache lifetimes based on the loaded value — e.g. a 5 s
  TTL for cache misses and a 5 min TTL for real objects.
  ```ts
  shield.getOrSet(key, loader, {
    ttlMs: (val) => val === null ? 5_000 : 300_000,
  });
  ```
  Returning `0` skips caching entirely for that call.

- **`StampedeShield.softPurge(key)`**
  Stampede-safe cache invalidation. After a DB mutation, `cache.delete(key)`
  removes the entry entirely and causes a thundering herd on the next burst.
  `softPurge` zeroes out only the *fresh* window (`expiry = 0`) while keeping
  the *stale* window alive — the next read returns the stale value instantly
  and triggers exactly one coalesced background refresh.
  ```ts
  await db.updateProduct(id, data);
  await shield.softPurge(`product:${id}`); // zero stampede
  ```

- **`AGENTS.md`** — guidance file for AI coding assistants (Copilot, Cursor,
  Gemini, Claude Code). Included in the published npm tarball.

- **`llms.txt`** — machine-readable package description following the emerging
  `llms.txt` convention. Included in the published npm tarball.

### Tests

- 12 new tests covering all four features (3 × `shouldCache`, 2 × `waitUntil`,
  3 × dynamic `ttlMs`, 4 × `softPurge`). Total: **63 tests**.

---

## [3.3.0] — 2026-11-23

### Fixed — BatchFlight & serializeKey (12 bugs total across v3.1–v3.3)

- **Bug 3.1 — Duplicate key safety in BatchFlight**
  Concurrent `load(1)` calls within the same window now share a single
  `waiters[]` array per deduplicated key. Previously a second `load(1)` could
  overwrite the first caller's resolver, leaving it pending forever.

- **Bug 3.2 — Map missing-key routes through `resolveEntry`**
  When `batchFn` returns a `Map` and a key is absent, the error is now
  wrapped in `BatchItemError` and routed through `resolveEntry()` so
  `loadMany()` returns a per-item `Error` instead of crashing the whole batch.
  Map lookups now try `rawKey` first then fall back to `serializedKey`.

- **Bug 3.3 — `loadMany([])` short-circuits**
  An empty array now returns `Promise.resolve([])` immediately without
  starting a batch timer or invoking `batchFn`.

- **Bug 3.4 — `serializeKey` edge-case crashes and collisions**
  - `BigInt` — previously threw `TypeError` from `JSON.stringify`
  - Circular objects — previously threw `RangeError: Maximum call stack size exceeded`
  - `Date` / `RegExp` — previously serialized to `"{}"` and collided
  - `NaN` / `Infinity` / `-Infinity` — previously all serialized to `"null"`
  - `Set([1, '1'])` — number and string elements now type-tagged (`n:1`, `s:1`)

### Tests

- 16 new regression tests (3 × dedup safety, 3 × Map lookup, 2 × empty
  `loadMany`, 10 × `serializeKey` edge cases). Total: **51 tests**.

---

## [3.2.0] — 2026-11-22

### Fixed — StampedeShield hardening

- **Bug 2.1 — Double background refresh race**
  A foreground cold miss coalescing with a running background refresh could
  trigger a second `startBackgroundRefresh`. Fixed with a `backgroundRefreshes`
  Set guard checked before every `singleFlight.do()` call.

- **Bug 2.2 — NaN trap in XFetch probabilistic expiry**
  `Math.random()` can return exactly `0`; `Math.log(0) = -Infinity`;
  `-Infinity * deltaMs * beta = NaN`; the refresh comparison silently
  evaluates to `false` and the XFetch early-refresh never fires.
  Fixed by clamping `Math.random()` to `≥ Number.EPSILON` and `deltaMs`
  to `≥ 1 ms`.

- **Bug 2.3 — Redis physical TTL discards `staleTtlMs`**
  `cache.set()` was called with `pxMs = ttlMs` only. Entries expired from
  the physical store before the stale window closed. Fixed: `pxMs = ttlMs + staleTtlMs`.
  `ShieldEnvelope` and `CacheAdapter` JSDoc updated for adapter authors.

- **Bug 2.4 — Unhandled rejection on background refresh failure**
  When `onBackgroundError` was omitted and the background loader threw, the
  rejection was unhandled. Now silently swallowed when no handler is provided;
  the handler's own throws are also caught.

### Tests

- 10 new tests. Total: **35 tests**.

---

## [3.1.0] — 2026-11-22

### Fixed — SingleFlight concurrency bugs

- **Bug 1.1 — ABA race in `removeEntry` / `forget()`**
  A flight completing at the same moment a new flight starts for the same key
  could cause the cleanup path to delete the new entry. Fixed by capturing a
  reference to the entry at creation and comparing with `===` before deletion.
  `forget()` now evicts without aborting; use `abort()` for hard cancellation.

- **Bug 1.2 — `structuredClone` throws `DataCloneError`**
  `clone: true` now wraps `structuredClone` in a try/catch and falls back to
  JSON round-trip then identity, so non-transferable values (functions,
  Symbols, Proxies, WeakMaps) don't crash all waiting callers.

- **Bug 1.3 — Timers and listeners keeping Node.js alive**
  All `setTimeout` calls are now `.unref()`'d. All `AbortSignal` listeners
  use `{ once: true }` and are explicitly removed in `removeEntry`.

- **Bug 1.4 — `wrap()` keying and `this` context loss**
  `wrap()` now uses `fn.apply(receiver, args)` to preserve method receiver
  context. The default serialized key includes `args.length` to distinguish
  zero-arg calls from explicit `undefined` arguments.

### Tests

- Initial 23 tests covering all four bug regressions plus core behaviour.

---

## [3.0.0] — 2026-11-04

### Added

- Initial public release with `SingleFlight`, `StampedeShield`,
  `BatchFlight`, `MemoryCacheAdapter`, and `serializeKey`.
- Full ESM + CJS dual build with 100% TypeScript type parity.
- Zero runtime dependencies.
- XFetch probabilistic early-expiry algorithm (Vattani et al., 2015).
- DataLoader-compatible `batchFn` API (Array or Map response).
- `AbortSignal` propagation through all three primitives.

---

[3.4.5]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.4.4...v3.4.5
[3.4.4]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.4.3...v3.4.4
[3.4.3]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.4.2...v3.4.3
[3.4.2]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.4.1...v3.4.2
[3.4.1]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.4.0...v3.4.1
[3.4.0]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.3.0...v3.4.0
[3.3.0]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.2.0...v3.3.0
[3.2.0]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.1.0...v3.2.0
[3.1.0]: https://github.com/mayankcodes-dev/flight-shield/compare/v3.0.0...v3.1.0
[3.0.0]: https://github.com/mayankcodes-dev/flight-shield/releases/tag/v3.0.0
