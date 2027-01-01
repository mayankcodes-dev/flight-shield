# <img src="./assets/logo.svg" alt="" width="32" height="32" align="absmiddle" /> flight-shield

`flight-shield` protects JavaScript and TypeScript services across **Node.js 20+, Bun, Deno 2, Cloudflare Workers, and Vercel Edge** from redundant upstream I/O by coalescing concurrent requests, guarding caches against stampedes, micro-batching N+1 reads, and wrapping HTTP routes in 3 lines. Zero runtime dependencies, zero Node-only imports, ESM + CJS with full TypeScript parity.

## Quick start

```sh
npm install flight-shield
```

```ts
import {
  singleFlight,
  StampedeShield,
  MemoryCacheAdapter,
  TieredCacheAdapter,
  createRedisAdapter,
  BatchFlight,
} from "flight-shield";
import { withWebShield, type CachedResponseSnapshot } from "flight-shield/http";

// 1. Coalesce concurrent identical calls into one upstream execution
const user = await singleFlight.do(
  `user:${id}`,
  (signal) => db.getUser(id, signal),
);

// 2. SWR + XFetch cache (Memory with maxBytes, Redis in 2 lines, or L1+L2 tiered)
const productShield = new StampedeShield<Product>(
  new TieredCacheAdapter<Product>({
    l1: new MemoryCacheAdapter({ maxEntries: 1_000, maxBytes: 16 * 1024 * 1024 }),
    l2: createRedisAdapter(redisClient, { prefix: "app:" }),
  }),
);
const product = await productShield.getOrSet(
  `product:${id}`,
  (signal) => db.getProduct(id, signal),
  { ttlMs: 30_000, staleTtlMs: 120_000, softTimeoutMs: 150 },
);

// 3. Protect Web/Edge HTTP routes in 3 lines (Next.js, Workers, Bun, Deno, Hono, Express, Fastify)
const httpShield = new StampedeShield<CachedResponseSnapshot>(
  new MemoryCacheAdapter({ maxEntries: 1_000, maxBytes: 16 * 1024 * 1024 }),
);
export const GET = withWebShield(httpShield, (req) => fetchProductResponse(req), {
  ttlMs: 30_000,
  staleTtlMs: 120_000,
  onCacheError: (err, op, key) => logger.warn({ err, op, key }),
});

// 4. Collect individual loads in a window into one capped batch request
const userBatch = new BatchFlight<number, User>(
  (ids, signal) => db.getUsersByIds(ids, signal),
  { maxBatchSize: 50, maxConcurrentBatches: 4, maxWindowMs: 10 },
);
const alice = await userBatch.load(1);
```

See the collapsible [Reference](#reference) sections and runnable [examples](./examples/README.md) below for full API signatures, Redis adapters, serialization rules, error contracts, and [machine-readable specs](./llms.txt).

## Configuration

Every primitive exposes per-call or per-instance options with safe defaults:

```ts
// SingleFlight: isolate caller references, bound flight lifetime, and support per-caller cancel
const user = await singleFlight.do(
  `user:${id}`,
  (signal) => db.getUser(id, signal),
  { timeoutMs: 2_000, clone: true, maxFlightWindowMs: 500, signal: req.signal },
);

// StampedeShield: dynamic TTL, soft timeout, fail-open Redis errors, telemetry, soft purge
const { value: item, status, shared } = await productShield.getOrSetWithMeta(
  `item:${id}`,
  (signal) => db.getItem(id, signal),
  {
    ttlMs: (val) => (val === null ? 5_000 : 300_000),
    staleTtlMs: 120_000,
    softTimeoutMs: 150,
    beta: 1,
    shouldCache: (val) => val !== null,
    waitUntil: ctx.waitUntil.bind(ctx),
    onCacheError: (err, op, key) => logger.warn({ err, op, key }),
    onBackgroundError: (err, key) => logger.warn({ err, key }),
  },
);
await productShield.softPurge(`item:${id}`);

// BatchFlight: control batch ceiling, concurrency cap, collection window, and key identity
const batch = new BatchFlight<string, Record<string, unknown>>(
  (keys, signal) => fetchRecords(keys, signal),
  { maxBatchSize: 50, maxConcurrentBatches: 4, maxWindowMs: 10, timeoutMs: 3_000 },
);
```

---

## Reference

<details>
<summary>SingleFlight — concurrent call deduplication and lifecycle control</summary>

Collapses concurrent calls sharing the same string `key` into a single execution of `fn`. Subsequent calls made after the active flight settles start a new flight.

### Signatures

```ts
class SingleFlight {
  get inFlightCount(): number;
  getStats(): SingleFlightStats; // { totalCalls, executedFlights, coalescedCalls, errors }
  resetStats(): void;
  do<T>(key: string, fn: (signal: AbortSignal) => Promise<T>, options?: FlightOptions<T>): Promise<T>;
  doWithMeta<T>(key: string, fn: (signal: AbortSignal) => Promise<T>, options?: FlightOptions<T>): Promise<FlightResult<T>>;
  wrap<Args extends unknown[], T>(
    fn: (...args: Args) => Promise<T>,
    options?: FlightOptions<T> & { keyFn?: (...args: Args) => string },
  ): (...args: Args) => Promise<T>;
  forget(key: string): boolean;
  abort(key: string): boolean;
}

export const defaultSingleFlight: SingleFlight; // singleton on globalThis
export const singleFlight: SingleFlight;        // alias of defaultSingleFlight
```

### Options (`FlightOptions<T>`)

| Option | Type | Default | Behavior |
|---|---|---|---|
| `timeoutMs` | `number` | `undefined` | Aborts the internal `AbortSignal` after `timeoutMs` ms and rejects all waiters. Must be finite and `>= 0`. |
| `clone` | `boolean \| ((val: T) => T)` | `false` | Clones the resolved value per caller (including initiator). `true` tries `structuredClone`, falls back to `JSON.parse(JSON.stringify(v))`, then identity if uncloneable (functions, symbols, circular without `toJSON`). |
| `maxFlightWindowMs` | `number` | `undefined` | Evicts the active key from the in-flight map after `maxFlightWindowMs` ms without aborting running work; subsequent callers start a new flight. Timer is `.unref()`'d. |
| `signal` | `AbortSignal` | `undefined` | Per-caller cancellation signal (e.g. `req.signal`). Rejects only that caller if aborted, leaving the shared upstream flight running for remaining callers. |

### `FlightResult<T>`

| Field | Type | Description |
|---|---|---|
| `value` | `T` | Resolved payload for this caller. |
| `shared` | `boolean` | `true` when `coalescedCount > 1`. |
| `coalescedCount` | `number` | Total callers attached to this flight. |

### Lifecycle methods (`wrap`, `forget`, `abort`, `inFlightCount`)

| API | Effect on in-flight map | Effect on `AbortSignal` / active waiters | Return |
|---|---|---|---|
| `forget(key)` | Evicts `key` if present (ABA reference-checked) | Does **not** abort; current waiters finish undisturbed | `boolean` (`true` if found) |
| `abort(key)` | Evicts `key` immediately | Fires `AbortController.abort()`; all waiters reject | `boolean` (`true` if found) |
| `timeoutMs` | Evicts `key` when timeout aborts `signal` | Fires `AbortSignal.timeout(timeoutMs)`; all waiters reject | — |
| `maxFlightWindowMs` | Evicts `key` when timer fires | Running work & current waiters settle normally | — |

```ts
// Instantiate an isolated SingleFlight instance for separate domains/subsystems
import { SingleFlight, singleFlight } from "flight-shield";

const authFlights = new SingleFlight();
console.log(authFlights.inFlightCount); // 0

// Preserves `this` context for class/object methods and distinguishes
// `fn()` from `fn(undefined)` when `keyFn` is omitted.
const loadUser = singleFlight.wrap(
  async (id: string) => db.getUser(id),
  { keyFn: (id) => `user:${id}`, clone: true },
);

// Telemetry / observability with doWithMeta
const { value, shared, coalescedCount } = await singleFlight.doWithMeta(
  `user:${id}`,
  (signal) => db.getUser(id, signal),
);
if (shared) {
  metrics.increment("coalesced_waiters", { coalescedCount });
}
```

Note: `wrap(fn)` forwards the original call arguments (`fn.apply(receiver, args)`) without injecting `signal`. Use `singleFlight.do(key, (signal) => ...)` whenever cancellation propagation via `AbortSignal` is needed.

</details>

<details>
<summary>StampedeShield and CacheAdapter — SWR, XFetch, shouldCache, dynamic ttlMs, waitUntil, softPurge</summary>

Provides a stale-while-revalidate (SWR) cache layer with XFetch probabilistic early-expiry and in-flight coalescing via `SingleFlight`.

### Signatures

```ts
class StampedeShield<T> {
  readonly cache: CacheAdapter<T>;
  readonly singleFlight: SingleFlight;

  constructor(cache?: CacheAdapter<T>, singleFlightInstance?: SingleFlight);
  getStats(): ShieldStats; // { freshHits, staleHits, misses, backgroundRefreshes, backgroundErrors, cacheErrors, hitRatio }
  resetStats(): void;
  getOrSet(
    key: string,
    loader: (signal: AbortSignal) => Promise<T>,
    options?: ShieldOptions<T>,
  ): Promise<T>;
  getOrSetWithMeta(
    key: string,
    loader: (signal: AbortSignal) => Promise<T>,
    options?: ShieldOptions<T>,
  ): Promise<ShieldResult<T>>;
  softPurge(key: string, options?: Pick<ShieldOptions<T>, "onCacheError">): Promise<void>;
}
```

### Options (`ShieldOptions<T>` extends `FlightOptions<T>`)

| Option | Type | Default | Behavior |
|---|---|---|---|
| `ttlMs` | `number \| ((value: T) => number)` | `60_000` | Fresh lifetime in ms. Function form computes TTL after `loader` resolves; returning `0` skips caching; returning negative or non-finite throws `RangeError`. |
| `staleTtlMs` | `number` | `0` | Additional stale-serving window in ms after `ttlMs`. Total store lifetime passed to `CacheAdapter.set` is `resolvedTtlMs + staleTtlMs`. |
| `softTimeoutMs` | `number` | `undefined` | Soft latency budget (ms) for stale entries. Waits up to `softTimeoutMs` for a coalesced refresh; the loaded value is `fresh` on a successful cache write, or `miss` if caching is skipped or fails open. If slow or failing, serves stale immediately while the refresh continues in background (`waitUntil` / `onBackgroundError`). |
| `beta` | `number` | `1` | XFetch aggressiveness (`0` disables probabilistic early refresh). Finite and `>= 0`. |
| `shouldCache` | `(value: T) => boolean` | `undefined` | Evaluated after `loader` resolves. Returning `false` returns `value` to callers without storing it in `cache`. |
| `waitUntil` | `(promise: Promise<unknown>) => void` | `undefined` | Receives background refresh promises so serverless runtimes (Cloudflare Workers, Vercel, Next.js `unstable_after`) do not terminate refreshes early. |
| `onCacheError` | `(error: unknown, op: "get" \| "set" \| "delete", key: string) => void \| Promise<void>` | `undefined` | Fail-open hook invoked when `cache.get`, `set`, or `delete` rejects (e.g. Redis timeouts). Cache reads fall back to `loader`; cache writes still return the loaded value. |
| `onBackgroundError` | `(error: unknown, key: string) => void \| Promise<void>` | `undefined` | Invoked if a background refresh rejects; omissions and throws inside this hook are caught safely. |
| `clone` | `boolean \| ((val: T) => T)` | `false` | Applied once when `getOrSet` returns cached or loaded values. |
| `timeoutMs` | `number` | `undefined` | Aborts the `loader` `AbortSignal` via `SingleFlight`. |
| `maxFlightWindowMs` | `number` | `undefined` | Forwarded to `SingleFlight` for foreground loads. |
| `signal` | `AbortSignal` | `undefined` | Per-caller `AbortSignal`; rejects only that caller without cancelling shared foreground loads or background SWR refreshes. |

### `ShieldResult<T>` (`getOrSetWithMeta`)

| Field | Type | Description |
|---|---|---|
| `value` | `T` | Resolved payload for this caller. |
| `status` | `"fresh" \| "stale" \| "miss"` | Whether the response came from fresh cache (including a successfully written refresh), stale cache, or an upstream load without a fresh cache result. |
| `revalidated` | `boolean` | `true` when this call initiated an async SWR or XFetch background refresh. |
| `shared` | `boolean` | `true` when multiple callers coalesced onto a cold/expired upstream flight. |
| `coalescedCount` | `number` | Total callers attached to a foreground flight (`0` if none, including background refreshes). |
| `cacheError` | `boolean` | `true` when a cache read or write failed and fell back via `onCacheError`. |

<details>
<summary>Prometheus metrics for cache reads and coalesced callers</summary>

Install `prom-client` in your application and define the instruments once. Serve
its registry from your usual metrics endpoint. These helpers return the original
value, so the caller can record a result where it already awaits the read.

```js
import { Counter, Histogram } from 'prom-client';

const reads = new Counter({
  name: 'app_cache_reads_total', help: 'Completed cache reads by outcome.', labelNames: ['status'],
});
const refreshes = new Counter({
  name: 'app_cache_refreshes_total', help: 'Started background refreshes.', labelNames: ['status'],
});
const fallbacks = new Counter({
  name: 'app_cache_fallbacks_total', help: 'Reads served after a cache error.',
});
const callers = new Histogram({
  name: 'app_flight_callers', help: 'Flight size seen by each foreground caller.',
  labelNames: ['operation', 'shared'], buckets: [1, 2, 4, 8, 16, 32],
});

export function recordFlight(result) {
  callers.observe({ operation: 'singleflight', shared: String(result.shared) }, result.coalescedCount);
  return result.value;
}

export function recordCache(result) {
  reads.inc({ status: result.status });
  if (result.revalidated) refreshes.inc({ status: result.status });
  if (result.cacheError) fallbacks.inc();
  if (result.status === 'miss') {
    callers.observe({ operation: 'cache', shared: String(result.shared) }, result.coalescedCount);
  }
  return result.value;
}

// At the call site:
// recordFlight(await singleFlight.doWithMeta(key, load));
// recordCache(await shield.getOrSetWithMeta(key, load, {
//   ttlMs: 60_000,
//   onCacheError: (error, operation) => console.warn('Cache operation failed', operation, error),
// }));
```

Providing `onCacheError` lets the read return a value after a cache failure so
`recordCache` can count the fallback. A refresh on a `fresh` read is an early XFetch refresh.
A refresh on a `stale` read is stale-while-revalidate. Two callers sharing one flight each observe a
flight size of two. Keep cache keys and user IDs out of the metric labels.

</details>

### Read state machine (`getOrSet`)

| Cache state | Condition (`now = Date.now()`) | Caller response | Upstream loader work |
|---|---|---|---|
| Fresh hit | `now < envelope.expiry` and XFetch condition `false` | Immediate `envelope.value` | None |
| Fresh hit (XFetch early trigger) | `now < envelope.expiry` and `now - max(1, deltaMs) * beta * ln(max(EPSILON, rand)) >= expiry` | Immediate `envelope.value` | At most 1 background refresh (guarded per key) |
| Stale hit | `envelope.expiry <= now < envelope.staleExpiry` | Immediate `envelope.value` | At most 1 background refresh (coalesced via `SingleFlight`) |
| Cold miss / hard expired | Absent or `now >= envelope.staleExpiry` | Waits on coalesced foreground flight | At most 1 foreground load (all concurrent callers wait together) |

### Cache-penetration protection & `softPurge(key)`

```ts
// Pattern A: never cache missing rows (every lookup hits DB, burst still coalesces)
const userA = await shield.getOrSet(`user:${id}`, () => db.findUser(id), {
  ttlMs: 300_000,
  shouldCache: (v) => v !== null,
});

// Pattern B: short negative-cache TTL for nulls, long TTL for real objects
const userB = await shield.getOrSet(`user:${id}`, () => db.findUser(id), {
  ttlMs: (v) => (v === null ? 5_000 : 300_000),
  staleTtlMs: 60_000,
});
```

Use `shield.softPurge(key)` after writes instead of `cache.delete(key)` when `staleTtlMs > 0`. It rewrites `envelope.expiry = 0` while keeping `envelope.staleExpiry` and remaining `pxMs` intact (or deletes the entry if `staleExpiry` has already elapsed). The next read returns stale data immediately and initiates one background refresh. When using `TieredCacheAdapter` across multiple pods, `softPurge(key)` invalidates local L1 and shared L2 immediately, while sibling pods retain their local L1 copy until `l1TtlCapMs` elapses.

### `CacheAdapter<T>`, `ShieldEnvelope<T>`, and `MemoryCacheAdapter<T>`

```ts
interface ShieldEnvelope<T> {
  value: T;
  deltaMs: number;
  expiry: number;
  staleExpiry: number;
}

interface CacheAdapter<T> {
  get(key: string): ShieldEnvelope<T> | null | undefined | Promise<ShieldEnvelope<T> | null | undefined>;
  set(key: string, envelope: ShieldEnvelope<T>, pxMs: number): void | Promise<void>;
  delete(key: string): void | Promise<void>;
}
```

Contract for custom adapters:
- Always expire stored entries using `pxMs` (equal to `ttlMs + staleTtlMs`), not `envelope.expiry`. Using `envelope.expiry` drops stale entries before the stale window runs.
- Return `undefined` or `null` on a miss.

`MemoryCacheAdapter<T>`: bounded cache in memory (`new MemoryCacheAdapter(maxEntries)` or `new MemoryCacheAdapter({ maxEntries?, maxBytes?, sizeOf?, evictionPolicy? })`). Defaults to `maxEntries: 1_000` and unbounded `maxBytes`. When `maxBytes` is set, entries are evicted according to the selected policy until `byteSize <= maxBytes` (purging expired entries first), and single entries larger than `maxBytes` are skipped cleanly. Defaults to a zero-allocation UTF-8 / JSON size estimator (`sizeOf` overrides it). Supports `evictionPolicy: "lru"` (default), `"sieve"` and `"s3-fifo"`. Exposes `.size`, `.byteSize`, `.maxEntries`, `.maxBytes`, `.evictionPolicy`, `.get()`, `.set()`, `.delete()`, `.clear()`, `.has(key)`, and `.keys()`. The inspection helpers do not promote entries under any eviction policy: `.has(key)` checks and removes the requested entry if its hard storage TTL has expired, while `.keys()` prunes expired entries and returns a snapshot of live keys in LRU-to-MRU order for `lru`, or insertion order for `sieve` and `s3-fifo`.

### L1 + L2 tiered cache (`TieredCacheAdapter`)

Compose a fast process-local L1 cache (`MemoryCacheAdapter`) in front of a shared L2 cache (`createRedisAdapter`) to eliminate Redis round-trips on hot keys while staying resilient to L2 outages:

```ts
import {
  StampedeShield,
  TieredCacheAdapter,
  MemoryCacheAdapter,
  createRedisAdapter,
} from "flight-shield";

const shield = new StampedeShield(
  new TieredCacheAdapter({
    l1: new MemoryCacheAdapter({ maxEntries: 1_000, maxBytes: 16 * 1024 * 1024 }),
    l2: createRedisAdapter(redisClient, { prefix: "app:" }),
    l1TtlCapMs: 30_000, // cap L1 backfill/write TTL; never extends expired L2 entries
    onL2Error: (err, op, key) => logger.warn({ err, op, key }), // fail open to L1
  }),
);
```

### Redis adapter (2-line setup via `createRedisAdapter`)

`createRedisAdapter(client, options?)` works with `node-redis` v4/v5, `ioredis` (auto-detected via `typeof client.status === "string"`), and Upstash Redis (**always pass `mode: "upstash"` explicitly** for REST clients), with zero extra dependencies and automatic `pxMs` (`ttlMs + staleTtlMs`) persistence.

```ts
// Using node-redis v4/v5:
import { createClient } from "redis";
import { StampedeShield, createRedisAdapter } from "flight-shield";

const redis = await createClient().connect();
export const shield = new StampedeShield(createRedisAdapter(redis, { prefix: "app:" }));
```

```ts
// Using ioredis (auto-detected):
import Redis from "ioredis";
import { StampedeShield, createRedisAdapter } from "flight-shield";

export const shield = new StampedeShield(createRedisAdapter(new Redis(), { prefix: "app:" }));
```

Options for `createRedisAdapter`: `{ prefix?, mode?: "auto" | "node-redis" | "ioredis" | "upstash", serialize?, deserialize? }`.

</details>

<details>
<summary>BatchFlight — adaptive micro-batching and response contracts</summary>

Accumulates individual `.load(key)` calls over a sliding window (`maxWindowMs`) up to `maxBatchSize` unique keys and invokes `batchFn(keys, signal)` once per batch.

### Signatures

```ts
interface BatchOptions<K> {
  maxBatchSize?: number; // default: 50 (positive safe integer)
  maxConcurrentBatches?: number; // default: unbounded (positive safe integer)
  maxWindowMs?: number;  // default: 10 (finite >= 0)
  keySerializer?: (key: K) => string; // default: serializeKey
  timeoutMs?: number;    // default: undefined (finite >= 0)
}

class BatchFlight<K, V> {
  constructor(
    batchFn: (
      keys: readonly K[],
      signal: AbortSignal,
    ) => Promise<ReadonlyArray<V | Error> | ReadonlyMap<K, V | Error>>,
    options?: BatchOptions<K>,
  );

  load(key: K): Promise<V>;
  loadMany(keys: readonly K[]): Promise<Array<V | Error>>;
  readonly pendingCount: number;
  flush(): void;              // triggers batch without awaiting batchFn; callers still await load()/loadMany()
  clear(reason?: unknown): number; // cancels timer, rejects queued waiters, returns deduplicated queued key count
}
```

### Behavioral invariants

1. **In-window deduplication**: Concurrent calls to `load(k)` (or `loadMany([k, k])`) resolving to the same serialized key coalesce onto one pending entry. `batchFn` receives unique `keys` only.
2. **Array response length check**: When `batchFn` returns an Array, `response.length` must equal `keys.length` (the deduplicated slice passed to `batchFn`). Mismatches reject all callers in that batch with an explicit length-mismatch `Error` to prevent off-by-one cross-key leaks (for example SQL `WHERE id IN (...)` returning fewer rows than requested keys).
3. **Map response matching**: When `batchFn` returns a `Map` (or `ReadonlyMap`), keys are indexed through `keySerializer` (default `serializeKey`), so equivalent object keys still match across serialization boundaries. Missing keys reject or return per-item `Error`s rather than throwing across sibling keys.
4. **Per-item errors**: Values in `Array` or `Map` that are `instanceof Error` reject only that key in `.load()`, and resolve as `Error` instances at the corresponding index in `.loadMany()`.
5. **Empty input**: `loadMany([])` resolves immediately to `[]` without starting a flush timer or calling `batchFn`.
6. **Batch concurrency**: `maxConcurrentBatches` limits simultaneous `batchFn` calls per loader. Flushed batches wait in FIFO order. The timeout starts at dispatch. If a loader ignores its abort signal, it keeps its slot until it settles, even after callers time out.
7. **Batch lifecycle**: `flush()` ends the current window immediately. `pendingCount` and `clear(reason?)` cover both the current window and batches waiting for a slot, with deduplication within each window. Clearing rejects those waiters without aborting active calls.

### Safe SQL `WHERE id IN (...)` / `ANY($1)` pattern

SQL databases return rows in arbitrary order and omit missing IDs. Always index rows by key or map them back in `keys` order:

```ts
const users = new BatchFlight<number, User>(async (ids, signal) => {
  const rows = await db.query<User>(
    "SELECT * FROM users WHERE id = ANY($1)",
    [ids],
    { signal },
  );
  // Option 1: Return a Map (missing IDs automatically become per-item errors)
  return new Map(rows.map((row) => [row.id, row]));

  // Option 2: Or map into an aligned Array matching `ids.length`
  // const byId = new Map(rows.map((row) => [row.id, row]));
  // return ids.map((id) => byId.get(id) ?? new Error(`User ${id} not found`));
});
```

</details>

<details>
<summary>serializeKey — deterministic type-tagged key serialization</summary>

Converts arbitrary JavaScript values into canonical, type-tagged strings safe for `Map` keys and cache identifiers.

```ts
import { serializeKey } from "flight-shield";

serializeKey({ b: 2, a: 1 }) === serializeKey({ a: 1, b: 2 }); // true
serializeKey(new Set(["b", "a"])) === serializeKey(new Set(["a", "b"])); // true
serializeKey(new Set([1, "1"])); // distinct: number:1 vs string:"1"
```

### Type tagging rules

| Input | Output format | Notes |
|---|---|---|
| `null` / `undefined` | `null` / `undefined` | Distinct tags |
| `string` / `boolean` | `string:"..."` / `boolean:true` | Prevents `"1"` vs `1` collision |
| `number` | `number:NaN`, `number:-0`, `number:Infinity`, `number:-Infinity`, `number:42` | Special IEEE-754 values distinguished |
| `bigint` | `bigint:123n` | Safe without `JSON.stringify` crash |
| `symbol` | `symbol:global:"k"` or `symbol:Symbol(...)` | Global registry symbols distinguished |
| `Date` | `date:"2026-..."` or `date:Invalid Date` | Distinguishes timestamps vs plain `{}` |
| `RegExp` | `regexp:"src"/"flags"` | Source and flags preserved |
| `Array` | `array:[...]` | Sparse slots encoded as `hole` |
| `Set` / `Map` | Sorted canonical entries | Order-independent serialization |
| Plain & class objects | Sorted enumerable keys | Unreadable getters encoded as `unreadable` |
| Circular references | `ref:N` | Tracked per serialization via `WeakMap` |

</details>

<details>
<summary>flight-shield/http — 3-line wrappers for Web, Next.js, Cloudflare Workers, Bun, Deno, Hono, Express, Fastify</summary>

`flight-shield/http` is a zero-dependency, zero-peerDep subpath export built on pure Web Standard APIs. It automatically bypasses non-`GET`/`HEAD` requests, caches `2xx` responses (skipping `Cache-Control: private`, `no-store`, and `no-cache`), strips `set-cookie`/`set-cookie2`, stores JSON-serializable response snapshots (UTF-8 / chunked base64, null-body safe for `204`/`304`/`HEAD`) so concurrent callers never hit `Body already read` and Redis/Upstash adapters work seamlessly, emits `X-Cache: FRESH | STALE | MISS`, wires cancellation signals and `waitUntil`, and fails open with `onCacheError`.

### Next.js App Router, Cloudflare Workers, Bun.serve, Deno.serve (`withWebShield`)

```ts
import { StampedeShield, MemoryCacheAdapter } from "flight-shield";
import { withWebShield, type CachedResponseSnapshot } from "flight-shield/http";

// Web/Edge wrappers (`withWebShield`, `withHonoShield`) cache `CachedResponseSnapshot` payloads.
const shield = new StampedeShield<CachedResponseSnapshot>(
  new MemoryCacheAdapter({ maxBytes: 16 * 1024 * 1024 }),
);

// Next.js App Router (`app/api/products/route.ts`), Bun.serve, or Deno.serve
export const GET = withWebShield(shield, (req) => fetchProducts(req), {
  ttlMs: 30_000,
  staleTtlMs: 120_000,
  softTimeoutMs: 150,
  debugHeaders: true, // optional: X-Cache-Revalidated, X-Flight-Shared, X-Flight-Coalesced, X-Cache-Error
  onCacheError: (err, op, key) => console.warn(op, key, err),
});

// Cloudflare Workers (auto-detects ctx.waitUntil)
export default {
  fetch: withWebShield(shield, (req, env, ctx) => handleRequest(req, env, ctx), {
    ttlMs: 15_000,
    staleTtlMs: 120_000,
  }),
};
```

<details>
<summary>Next.js App Router — <code>after()</code> as <code>waitUntil</code>, and <code>softPurge()</code> from a Server Action</summary>

On serverless platforms the function can freeze as soon as the `Response` is
sent, which would drop the background SWR refresh `withWebShield` starts
after serving a stale snapshot. Next.js `after()` (stable in Next 15;
`unstable_after` in earlier 15 canaries) keeps the function alive for that
work, so pass it as `waitUntil`. Keep one shared shield singleton so the
route handler and the mutating Server Action purge the same cache:

```ts
// lib/product-shield.ts
import { MemoryCacheAdapter, StampedeShield } from "flight-shield";
import type { CachedResponseSnapshot } from "flight-shield/http";

// For multiple instances, swap MemoryCacheAdapter for
// TieredCacheAdapter + Redis so every pod shares the cache.
export const productHttpShield = new StampedeShield<CachedResponseSnapshot>(
  new MemoryCacheAdapter({ maxBytes: 16 * 1024 * 1024 }),
);

// One explicit key per product, used by both the GET route and the purge.
export const productKey = (id: string) => `product:${id}`;
```

```ts
// app/api/products/[id]/route.ts
import { after } from "next/server";
import { withWebShield } from "flight-shield/http";
import { productHttpShield, productKey } from "@/lib/product-shield";

export const GET = withWebShield(
  productHttpShield,
  async (req, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params;
    const product = await db.getProduct(id);
    return Response.json(product);
  },
  {
    ttlMs: 30_000,
    staleTtlMs: 120_000,
    // Keep the background refresh alive after the response is sent.
    waitUntil: (promise) => after(() => promise),
    // Explicit key: the Server Action below purges exactly this string.
    key: (req) => productKey(new URL(req.url).pathname.split("/").pop()!),
  },
);
```

```ts
// app/products/actions.ts
"use server";

import { productHttpShield, productKey } from "@/lib/product-shield";

export async function updateProduct(id: string, patch: ProductPatch) {
  await db.updateProduct(id, patch);
  // After the write commits: the next GET serves the stale snapshot
  // immediately and refreshes it in the background, instead of every
  // concurrent reader blocking on a cold miss.
  await productHttpShield.softPurge(productKey(id));
}
```

A `PATCH` Route Handler works the same way: write first, then
`await productHttpShield.softPurge(productKey(id))` before responding.

> **The purge key must match the cache key.** With the explicit `key` above,
> purge `productKey(id)`. If you omit `key`, `withWebShield` uses
> `defaultHttpKey(request)` — `GET:<origin><pathname>?<sorted query>` — so
> the purge must reproduce that exact string, origin included. That breaks
> silently when preview and production hostnames differ, which is why this
> recipe uses an explicit route key. `softPurge()` on a key that was never
> cached is a no-op, so a mismatched key fails quietly: the stale entry
> simply lives out its `staleTtlMs`.

</details>

### Hono (`withHonoShield`)

```ts
import { Hono } from "hono";
import { StampedeShield, MemoryCacheAdapter } from "flight-shield";
import { withHonoShield, type CachedResponseSnapshot } from "flight-shield/http";

const app = new Hono();
const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());

app.get(
  "/products/:id",
  withHonoShield(shield, { ttlMs: 30_000, staleTtlMs: 120_000 }),
  async (c) => c.json(await db.getProduct(c.req.param("id"))),
);
```

### Express & Fastify (`withExpressShield` / `withFastifyShield` / `createHttpShield`)

```ts
import { StampedeShield, createRedisAdapter } from "flight-shield";
import { createHttpShield } from "flight-shield/http";

const http = createHttpShield(
  new StampedeShield<Product>(createRedisAdapter(redis, { prefix: "api:" })),
  { ttlMs: 30_000, staleTtlMs: 120_000, onCacheError: (err, op, key) => logger.warn({ err, op, key }) },
);

// Express — automatically aborts caller on res.on('close') without killing shared loads
app.get("/products/:id", http.express((req, signal) => db.getProduct(req.params.id, signal)));

// Fastify
fastify.get("/products/:id", http.fastify((req, signal) => db.getProduct(req.params.id, signal)));
```

### NestJS (Express) with an injectable Redis-backed shield

Register a singleton provider in the module that owns your public read endpoint. This example assumes `ProductsDataModule` exports `ProductsService` and a connected `PRODUCT_REDIS` (`node-redis` v5), whose lifecycle your app manages. `findPublic` returns the same public DTO for every caller, or `null` for a missing product.

```ts
import {
  Controller, Get, Inject, Logger, Module, NotFoundException, Param, Res,
} from "@nestjs/common";
import type { Response } from "express";
import type { RedisClientType } from "redis";
import { StampedeShield, createRedisAdapter } from "flight-shield";
import { PRODUCT_REDIS, ProductsDataModule, ProductsService } from "./products-data";
import type { PublicProduct } from "./products-data";

export const PRODUCT_SHIELD = Symbol("PRODUCT_SHIELD");
export const productKey = (id: string) => `product:${id}`;
const cacheLogger = new Logger("ProductCache");
export const onCacheError = (_error: unknown, op: "get" | "set" | "delete") => {
  cacheLogger.warn(`Product cache ${op} failed`);
};

@Controller("products")
class ProductsController {
  constructor(
    @Inject(ProductsService) private readonly products: ProductsService,
    @Inject(PRODUCT_SHIELD) private readonly shield: StampedeShield<PublicProduct | null>,
  ) {}

  @Get(":id")
  async read(@Param("id") id: string, @Res({ passthrough: true }) res: Response) {
    const { value, status } = await this.shield.getOrSetWithMeta(
      productKey(id),
      (signal) => this.products.findPublic(id, signal),
      { ttlMs: 30_000, staleTtlMs: 120_000, shouldCache: (value) => value !== null, onCacheError },
    );
    if (value === null) throw new NotFoundException();
    res.setHeader("X-Cache", status.toUpperCase()); // FRESH | STALE | MISS
    return value;
  }
}

@Module({
  imports: [ProductsDataModule],
  controllers: [ProductsController],
  providers: [{
    provide: PRODUCT_SHIELD,
    inject: [PRODUCT_REDIS],
    useFactory: (redis: RedisClientType) => new StampedeShield<PublicProduct | null>(
      createRedisAdapter(redis, { prefix: "catalog:v1:" }),
    ),
  }],
  exports: [PRODUCT_SHIELD],
})
export class ProductsModule {}
```

In the authorized write path, inject the same `PRODUCT_SHIELD` and run `await shield.softPurge(productKey(id), { onCacheError })` **after** the database commit. `softPurge` allows the next read to return `STALE` while it refreshes; do not use it when a write must be immediately visible. `onCacheError` lets reads fall back to the data source and logs invalidation failures without undoing a committed write. Redis shares cache entries across instances, but in-flight coalescing is per process. Keep this recipe to public DTOs; responses that vary by tenant, user, or permission must not use this shared key.

### GraphQL / Request-scoped `BatchFlight` (eliminating N+1 without cross-user leakage)

Create request-dependent `BatchFlight` instances per HTTP request in GraphQL/API context so auth headers or tenant scopes never mix:

```ts
function createLoaders(viewerTenantId: string) {
  return {
    users: new BatchFlight<number, User>(async (ids, signal) => {
      const rows = await db.getUsersForTenant(viewerTenantId, ids, signal);
      return new Map(rows.map((u) => [u.id, u]));
    }),
  };
}
```

<details>
<summary>Prisma — batch N+1 queries with BigInt IDs</summary>

Create the loader once per request with the authenticated tenant ID. This example uses a Prisma `User` model with a `BigInt` ID and a `String` tenant ID.

```ts
import type { PrismaClient, User } from "@prisma/client";
import { BatchFlight } from "flight-shield";

function createUserLoader(prisma: PrismaClient, tenantId: string) {
  return new BatchFlight<bigint, User>(
    async (ids) => {
      const rows = await prisma.user.findMany({
        where: { tenantId, id: { in: [...ids] } },
      });
      return new Map(rows.map((user) => [user.id, user]));
    },
    { maxBatchSize: 50, maxConcurrentBatches: 2, maxWindowMs: 2 },
  );
}
```

Put the loader in your request context and call `context.users.load(userId)` from each resolver. The default key serializer handles `bigint` directly. The map matches rows to IDs regardless of database return order, and a missing ID rejects only its own load. For Drizzle, use the same pattern with `inArray(users.id, [...ids])` and a tenant filter in the query.

Request scoping keeps queued and in-flight lookups from different tenants separate. The tenant filter also enforces that boundary in the database query. Share the Prisma client across requests and size `maxConcurrentBatches` with the database pool's connection limit in mind. This option caps concurrency per loader, so concurrent requests can still share and contend for the same pool.

</details>

### HTTP upstream `AbortSignal` passthrough

`SingleFlight`, `StampedeShield`, and `BatchFlight` pass an `AbortSignal` into loader callbacks so timeouts cancel underlying `fetch()` or driver queries cleanly:

```ts
const payload = await singleFlight.do(
  `external:${serializeKey(params)}`,
  (signal) => fetch(url, { signal }).then((res) => res.json()),
  { timeoutMs: 1_500 },
);
```

</details>

<details>
<summary>Migrating from <code>dataloader</code> to <code>BatchFlight</code></summary>

`BatchFlight` covers the batching half of `dataloader`: keys queued inside a
window are deduplicated and handed to one batch function. The batch function
receives `(keys, signal)` — an `AbortSignal` `dataloader` does not pass — and
returns either an array aligned one-for-one with `keys` or a
`Map<K, V | Error>`, so a missing row rejects only its own `load()`.

```ts
import { BatchFlight } from "flight-shield";

// dataloader
// const userLoader = new DataLoader<number, User>(
//   async (ids) => {
//     const rows = await db.getUsers(ids);
//     const byId = new Map(rows.map((u) => [u.id, u]));
//     return ids.map((id) => byId.get(id) ?? new Error(`user ${id} not found`));
//   },
//   { maxBatchSize: 100, cacheKeyFn: (id) => String(id) },
// );

// flight-shield
const userLoader = new BatchFlight<number, User>(
  async (ids, signal) => {
    const rows = await db.getUsers(ids, signal);
    return new Map(rows.map((u) => [u.id, u]));
  },
  {
    maxBatchSize: 100, // flush as soon as 100 unique keys are queued (default 50)
    maxWindowMs: 10, // ...or after this long, whichever comes first (default 10)
    maxConcurrentBatches: 4, // FIFO cap on unsettled batch calls (default unbounded)
    timeoutMs: 2_000, // abort the batch function's signal after this long
    keySerializer: (id) => String(id), // defaults to the canonical serializeKey()
  },
);

const user = await userLoader.load(42);
const results = await userLoader.loadMany([1, 2, 3]); // Array<User | Error>, per-key errors preserved
userLoader.flush(); // dispatch queued keys now instead of waiting for maxWindowMs
userLoader.clear(); // reject pending (not in-flight) callers; returns how many were cleared
console.log(userLoader.pendingCount); // queued keys not yet dispatched
```

| `dataloader` | `flight-shield` (`BatchFlight`) | Notes |
| --- | --- | --- |
| `new DataLoader(fn, { maxBatchSize })` | `new BatchFlight(fn, { maxBatchSize, maxWindowMs })` | `fn(keys, signal)` receives an `AbortSignal` |
| `loader.load(key)` / `loader.loadMany(keys)` | `batch.load(key)` / `batch.loadMany(keys)` | `loadMany` returns `Array<V \| Error>` preserving per-key errors |
| `batchScheduleFn` | `maxWindowMs` + `flush()` | `flush(): void` drains immediately without awaiting the batch function |
| `cacheKeyFn` | `keySerializer` | Defaults to the canonical `serializeKey()` |
| `loader.clearAll()` | `batch.clear(reason?)` | Cancels the queued timer and rejects *pending* (not in-flight) callers |
| *(manual concurrency cap)* | `maxConcurrentBatches` | FIFO cap prevents bursts from opening unbounded DB queries |
| Per-request memoization cache | Pair with `StampedeShield` (below) | `BatchFlight` does **not** memoize resolved values across separate calls |

> **No cross-call memoization:** unlike `dataloader`'s per-instance cache,
> `BatchFlight` coalesces and batches within a window only. Calling
> `load(42)` again after the first call resolves queues a fresh batch. If you
> want resolved values cached across calls, put a `StampedeShield` in front:

```ts
import { BatchFlight, MemoryCacheAdapter, StampedeShield } from "flight-shield";

const shield = new StampedeShield<User>(new MemoryCacheAdapter());

function loadUser(id: number): Promise<User> {
  return shield.getOrSet(`user:${id}`, () => userLoader.load(id), {
    ttlMs: 30_000,
    staleTtlMs: 120_000,
  });
}
```

Create the loader per request when the batch function depends on request
auth or tenant context, so queued keys from different callers never share a
query (see the GraphQL recipe above). A shared loader is fine only when every
caller may see the same rows.

</details>

<details>
<summary>Comparison, XFetch tuning, module formats, and FAQ</summary>

### Choosing a primitive

| Situation | Use |
|---|---|
| Hot endpoint receives 100 simultaneous requests for the exact same uncached key | `singleFlight.do()` |
| Read endpoint tolerates brief staleness and needs instant responses during refresh | `StampedeShield` |
| Loop or GraphQL resolvers trigger dozens of `findById(id)` calls in one tick | `BatchFlight` |
| Need order-independent canonical string keys from nested objects, `BigInt`, `Set`, `Map` | `serializeKey()` |

### Why not a 10-line `Map<string, Promise>`?

A quick `Map` works in a demo, then breaks under real traffic:
- **Shared object mutations:** One caller changing a returned object corrupts it for every concurrent caller (`clone: true` prevents this).
- **Disconnect & timeout leaks:** Cancelling one HTTP request can kill everyone else's flight — or leave slow work and timers hanging after timeouts (`signal` + `timeoutMs`).
- **Cache purge races:** Slow queries that started before an update can overwrite fresh writes once they finish (`softPurge()` prevents this).
- **Redis hiccups & early expiry:** Dropping a Redis packet crashes the route unless cache errors fail open (`onCacheError`), and wrong TTL math drops stale fallbacks (`createRedisAdapter()` handles this).

### How `flight-shield` compares

| Feature | `flight-shield` | `dataloader` | `async-cache-dedupe` | `bentocache` |
|---|---|---|---|---|
| Runtime dependencies | `0` | `0` | `1+` (cache/store deps) | Multi-driver |
| Universal runtimes (Node 20+, Bun, Deno, Edge) | Zero Node-only imports + pure Web-API smoke suite | Node-focused | Node-focused | Node-focused |
| In-flight `SingleFlight` coalescing | Built-in (`forget`, `abort`, `clone`, `timeoutMs`, per-caller `signal`, `getStats`) | Per-request cache only | Built-in | Built-in |
| SWR + XFetch + `softTimeoutMs` + `TieredCacheAdapter` | Built-in + `maxBytes` LRU + `softPurge` + `waitUntil` + `onCacheError` + `createRedisAdapter` | No | SWR only (no XFetch) | Tiered + grace (no XFetch) |
| 3-line HTTP route wrapper (`flight-shield/http`) | Built-in (Web, Next.js, Workers, Hono, Express, Fastify) | No | No | No |
| Windowed N+1 micro-batching | Built-in (`BatchFlight` + `maxConcurrentBatches`) | Built-in | No | No |
| Circular / `BigInt` / `Set` / `Map` key serializer | Built-in (`serializeKey`) | `cacheKeyFn` | Custom serialize | String keys |

### Tuning `StampedeShield` (`ttlMs`, `staleTtlMs`, `beta`)

- **Conservative baseline:** `ttlMs: 30_000, staleTtlMs: 120_000, beta: 1` (XFetch standard default).
- **Aggressive pre-warming:** raise `beta` to `2`–`3` for slow loaders where expiry spikes are costly.
- **Deterministic expiry (no early refresh):** set `beta: 0`; refresh only triggers once `now >= expiry` inside `staleTtlMs`.
- **Disable SWR entirely (pure cached single-flight):** set `staleTtlMs: 0, beta: 0`.

### Exports and runtime compatibility

| Entry / Runtime | Import / Target | Types | Verified |
|---|---|---|---|
| `flight-shield` (ESM) | `./dist/index.js` | `./dist/index.d.ts` | `publint` + `attw` (`node10`, `node16`, `bundler`) |
| `flight-shield` (CJS) | `./dist/index.cjs` | `./dist/index.d.cts` | `publint` + `attw` (`node10`, `node16`, `bundler`) |
| `flight-shield/http` (ESM) | `./dist/http.js` | `./dist/http.d.ts` | `publint` + `attw` (`node10`, `node16`, `bundler`) |
| `flight-shield/http` (CJS) | `./dist/http.cjs` | `./dist/http.d.cts` | `publint` + `attw` (`node10`, `node16`, `bundler`) |
| Node.js 20 / 22 / 24 | ESM + CJS | Yes | CI matrix (`unit`, `integration`, coverage) |
| Bun | ESM + Web APIs | Yes | Smoke suite (`scripts/runtime-smoke.mjs`) |
| Deno 2 | ESM + Web APIs | Yes | Smoke suite (`scripts/runtime-smoke.mjs`) |
| Cloudflare Workers / Vercel Edge | Zero Node-only imports | Yes | Static check + numeric-timer edge smoke mode |
| Tree-shaking | `"sideEffects": false` | — | Verified |

### FAQ

- **Is `flight-shield` distributed across multiple pods?** Process-local coordination (`SingleFlight` and `BatchFlight`) runs in-memory per instance. Share cache state across instances out of the box with `createRedisAdapter()` (`node-redis`, `ioredis`, Upstash) or `TieredCacheAdapter` (`MemoryCacheAdapter` L1 + Redis L2).
- **Should write operations (`POST`, `PATCH`, `DELETE`) be coalesced?** No. Only coalesce idempotent reads where every waiter expects an identical result.
- **What happens if `batchFn` returns fewer rows than unique `keys`?** Array responses whose length differs from `keys.length` reject the entire batch cleanly instead of shifting results across callers. Return a `Map<K, V | Error>` when partial keys may be missing.
- **Why does `softPurge(key)` beat `cache.delete(key)`?** Deleting a key removes the stale fallback, causing the next concurrent read burst to block on a cold miss. `softPurge(key)` keeps the stale value available so readers return immediately while one background refresh updates the store.

</details>

<details>
<summary>Agent integration, constraints, and error matrix</summary>

Machine-readable API contracts, critical invariants, and canonical snippets for LLMs and coding tools ship inside the published package at [`llms.txt`](./llms.txt).

### Critical invariants for automated code generation

- **Do not coalesce mutations**: Writes (`INSERT`, `UPDATE`, `DELETE`) carry distinct caller intent and must never share a flight.
- **Pass `pxMs`, never `envelope.expiry`, to Redis TTLs**: `CacheAdapter.set(key, envelope, pxMs)` passes `ttlMs + staleTtlMs` as `pxMs`. Expiring keys on `envelope.expiry` deletes stale entries prematurely and breaks SWR.
- **Always pass `waitUntil` in serverless environments**: Runtimes such as Cloudflare Workers, Vercel Functions, and Next.js App Router freeze or cancel background promises once the HTTP response finishes unless registered with `waitUntil`.
- **Use `shield.softPurge(key)` after writes**: Avoid `cache.delete(key)` when `staleTtlMs > 0`.
- **Scope multi-tenant keys explicitly**: Always embed tenant/auth identifiers inside keys (`tenant:${tenantId}:...`).

### Error matrix

| Failure source | `SingleFlight` | `StampedeShield` | `BatchFlight` |
|---|---|---|---|
| Upstream loader rejects | Waiters for that flight reject; key evicted for fresh retry | Cold foreground load rejects; background SWR failure serves stale and calls `onBackgroundError` | All keys in that batch reject |
| Cache backend rejects | — | Throws unless `onCacheError` is passed (which fails open to `loader` / returns value) | — |
| Per-caller `signal` aborts | Rejects only that caller; shared flight continues | Rejects only that caller; foreground/background loads continue | — |
| `timeoutMs` expires | `AbortSignal` aborts; waiters reject | Loader `AbortSignal` aborts; cold load rejects | Batch `AbortSignal` aborts; batch rejects |
| Item-level `Error` in batch result | — | — | Only that key rejects in `load()`; returned inline in `loadMany()` |
| Missing key in `Map` batch result | — | — | Treated as per-item `Error` |
| Length mismatch in `Array` batch result | — | — | Entire batch rejects with length-mismatch `Error` |
| Uncloneable value with `clone: true` | Falls back `structuredClone` -> JSON -> original ref | Same fallback | — |

</details>

<details>
<summary>Benchmarks, tests, and package verification</summary>

![flight-shield real PostgreSQL 18.7 + Redis 7.0 spike and chaos benchmark](./benchmarks/real-world/results/stampede-chaos-chart.svg)

Full reproducible suite, Docker Compose / `k6` setup, and raw JSON outputs live under [`benchmarks/real-world/`](./benchmarks/real-world/README.md).

### 1. Real PostgreSQL 18.7 + Redis 7.0 + HTTP spike & chaos (`npm run bench` in `benchmarks/real-world`)

- **Phase A (120-caller cold/hot spike, `pg.Pool max=10`, `pg_sleep(20ms)`):** Unguarded Postgres had **120 DB queries, 75 failures (62.5%), p99 `311.96 ms`** → `SingleFlight`: **1 DB query, 0 failures, p99 `57.38 ms`** → `TieredCacheAdapter`: **0 DB queries, 0 failures, p99 `30.18 ms`**.
- **Phase B (4 invalidations / 3.2s, 40 VUs):** `redis.del()`: **160 DB queries, `3,830.3 req/s`, p99 `49.48 ms`** vs `shield.softPurge()`: **4 DB queries (40× fewer), `5,995.3 req/s` (+56.5%), p99 `17.88 ms` (2.77× lower)**.
- **Phase C (live Redis TCP killed mid-traffic, 1.0s–2.6s, 25 VUs):** Naive Redis: **11,916 / 23,669 HTTP 5xx (50.34%)** vs `flight-shield`: **0 / 26,825 errors (0%)**.

### 2. Memory OOM survival (`--max-old-space-size=128`, 1,000 × 250 KiB unique payloads)

| Cache | Exit Code | Outcome | Retained | Peak Heap |
| --- | ---: | --- | --- | ---: |
| Unbounded `Map` | 134 | CRASH (OOM) | crashed | exceeded 128 MiB |
| `MemoryCacheAdapter({ maxBytes: 16 MiB })` | 0 | SURVIVED | 65 entries (15.87 MiB) | 82.52 MiB |

### 3. Fair head-to-head on identical infra (Node.js `v26.13.1`, Redis 7.0 TCP)

| Scenario | `flight-shield` (LRU) | `flight-shield` (SIEVE) | `async-cache-dedupe` (2 deps) | `bentocache` (6 deps) |
| --- | ---: | ---: | ---: | ---: |
| Memory hot reads (20k ops) | 552,688 ops/s | **1,315,028 ops/s** | 364,576 ops/s | 211,943 ops/s |
| Tiered L1 + Redis L2 (20k ops) | 937,462 ops/s | **1,227,672 ops/s** | — | 192,894 ops/s |
| Single-tier Redis L2 (500 ops, TCP) | 3,509 ops/s | — | 3,895 ops/s | 3,283 ops/s |
| Cold-miss herd (200 callers, 20 ms loader, Redis L2) | 1 DB call · 38.58 ms wall | — | 1 DB call · 28.36 ms wall | 1 DB call · 146.51 ms wall |

**Eviction hit ratio (Zipf `s=1.0` + 25% one-hit-wonder scan, `cap=500`, `60,000` ops):** `lru` `43.86%` (`54.99 ms`) → `sieve` **`52.22%`** (`22.89 ms`) → `s3-fifo` **`53.29%`** (`43.88 ms`).

### 4. Real PostgreSQL 18.7 N+1 fan-out (500 lookups, 250 unique IDs, `pg.Pool max=10`)

| Strategy | SQL Queries | Rows Fetched | p50 | p99 | Wall |
| --- | ---: | ---: | ---: | ---: | ---: |
| Unbatched `SELECT` (N+1) | 500 | 500 | 177.44 ms | 389.42 ms | 421.82 ms |
| `BatchFlight` (default, `maxBatchSize: 50, maxConcurrent: 4`) | 10 | 500 | 12.46 ms | 24.20 ms | 31.10 ms |
| `BatchFlight` (`coalesceInFlight: true`, `maxBatchSize: 50, maxConcurrent: 4`) | **5** | **250** | **11.96 ms** | **13.79 ms** | **15.22 ms** |

### Capped-pool contention benchmark (`npm run bench:pool`)

Measured with `node benchmarks/pool-contention.bench.mjs` on Node.js v26.13.1 (x64-win32), 200 concurrent callers competing for a bounded DB pool (`maxConnections: 10`, `query: 25ms`, `acquireTimeout: 150ms`, simulated Redis L2 RTT `2ms`):

| Strategy | DB queries | Redis L2 reads | Failures | Avg wait | p50 | p95 | p99 | Wall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Unguarded pool | 50 | 0 | 150 | 60.5 ms | 161.91 ms | 162.45 ms | 162.78 ms | 163.23 ms |
| `SingleFlight` | 1 | 0 | 0 | 0.0 ms | 28.90 ms | 28.98 ms | 28.99 ms | 30.00 ms |
| `StampedeShield` SWR (post-`softPurge`) | 1 | 200 | 0 | 0.0 ms | 8.73 ms | 8.77 ms | 8.77 ms | 10.24 ms |
| `TieredCacheAdapter` (L1 + Redis L2) | 0 | 0 | 0 | 0.0 ms | 0.66 ms | 0.95 ms | 0.99 ms | 1.31 ms |

### Mitata microbenchmark (`npm run bench`)

Measured with [mitata](https://github.com/evanwashere/mitata) (`node --expose-gc benchmarks/coalesce.bench.mjs`) on Node.js v26.13.1 (x64-win32), AMD Ryzen 5 5600H, 200 concurrent callers, 10 ms simulated upstream I/O:

| Measurement | Without coalescing | With `SingleFlight` | Delta |
|---|---:|---:|---|
| Single 200-caller burst upstream calls | 200 | 1 | 200x fewer upstream calls |
| Single 200-caller burst heap delta | +231.61 KiB | +158.84 KiB | -31.4% heap allocation |
| Mitata full run upstream executions | 9,000 | 44 | -99.5% total upstream calls |
| Mitata p99 allocation range (per iter) | 244.94 KiB | 139.53 KiB | -43.0% p99 memory |
| `serializeKey` (nested object + BigInt + Map) | — | 14.63 µs/iter | 68,337 ops/s |

Note on burst wall-clock time: coalesced callers share a single I/O round-trip (10 ms) plus microtask fan-out, yielding ~16 ms average iteration time in mitata (`16.23 ms` baseline vs `16.54 ms` coalesced under unbounded in-memory concurrency). Real database pools amplify throughput savings because baseline calls queue on finite connection limits.

### Local development commands

```sh
npm install
npm run typecheck        # strict tsc check across src/, test/, and configs
npm run build            # ESM + CJS + .d.ts / .d.cts via tsup
npm run test:unit        # per-module unit tests under test/unit/
npm run test:integration # cross-module HTTP, Redis, batch, and dist integration tests
npm run test:coverage    # unified unit + integration suite with V8 coverage gates
npm run check:exports    # publint validation
npm run check:types      # publint + @arethetypeswrong/cli tarball check
npm run check:universal  # verify zero Node-only imports in dist/ bundles
npm run smoke            # pure Web-API + numeric-timer edge smoke suite
npm run bench            # build + mitata coalescing benchmark
npm run bench:pool       # build + bounded DB pool contention benchmark
```

</details>

<details>
<summary>Research foundation &amp; standards compliance</summary>

`flight-shield` is grounded in peer-reviewed systems research — distinguishing clearly between algorithms **implemented and compliant** in the package, **partially implemented / inspired** mechanisms, and papers **researched and benchmarked only** (intentionally excluded from core to keep the bundle small and zero-dependency):

### Peer-reviewed research papers

| Paper | Authors &amp; Venue | How `flight-shield` applies it | Status |
| --- | --- | --- | --- |
| *Optimal Probabilistic Cache Stampede Prevention* (**XFetch**) | A. Vattani, F. Chierichetti &amp; K. Lowenstein (2015) | `StampedeShield` computes `now - Math.max(1, deltaMs) * beta * Math.log(Math.max(EPSILON, Math.random())) >= expiry` (skipping RNG when `beta === 0`) to trigger one early background refresh without stampedes | **Implemented &amp; compliant** |
| *SIEVE is Simpler than LRU: an Efficient Turn-Key Eviction Algorithm for Web Caches* (**SIEVE**) | Y. Zhang, J. Yang, Y. Yue, Y. Vigfusson &amp; K. V. Rashmi (**USENIX NSDI 2024**) | `MemoryCacheAdapter({ evictionPolicy: 'sieve' })` — FIFO queue with 1-bit `visited` flag and persistent `hand` pointer; zero `Map` reordering on cache hits | **Implemented &amp; compliant** |
| *FIFO queues are all you need for cache eviction* (**S3-FIFO**) | J. Yang, Y. Zhang, Z. Qiu, Y. Yue &amp; K. V. Rashmi (**ACM SOSP 2023**) | `MemoryCacheAdapter({ evictionPolicy: 's3-fifo' })` — Small (10%), Main (90%), and bounded metadata-only Ghost FIFO queues with 2-bit saturating frequency counters (`0..3`) for quick demotion and ghost-guided admission | **Implemented &amp; compliant** |
| *Clipper: A Low-Latency Online Prediction Serving System* (Adaptive Micro-Batching) | D. Crankshaw, X. Wang, G. Zhou, M. J. Franklin, J. E. Gonzalez &amp; I. Stoica (**USENIX NSDI 2017**) | `BatchFlight` optional `targetLatencyMs` runs an AIMD feedback loop (`+1` on SLO-meeting full batches, `×0.5` on overshoot, clamped to `[1, maxBatchSize]`), paired with `maxConcurrentBatches` FIFO backpressure and optional `coalesceInFlight` | **Implemented &amp; compliant** |
| *The Tail at Scale* | J. Dean &amp; L. A. Barroso (**CACM 2013**) | `TieredCacheAdapter` optional `circuitBreaker: { failureThreshold, cooldownMs }` sheds dead-L2 tail latency via fail-fast open state and a single half-open probe; `softTimeoutMs` caps stale-refresh wait time. *(Multi-replica hedged/tied requests are out of scope for a single-process library.)* | **Partially implemented** |
| *Hashed and Hierarchical Timing Wheels* / *Hyperbolic Caching* | G. Varghese &amp; T. Lauck (**SOSP 1987**) · A. Blankstein, S. Sen &amp; M. J. Freedman (**USENIX ATC 2017**) | `MemoryCacheAdapter` tracks a scalar `minExpiresAt` bound to skip `O(n)` expiry sweeps in `O(1)` when no entry can be expired. *(Full hyperbolic random-sampling cost classes are not implemented in core.)* | **Inspired / partial** |
| *TinyLFU: A Highly Efficient Cache Admission Policy* (**W-TinyLFU**) | G. Einziger, R. Friedman &amp; B. Manes (**ACM TOS 2017**) | Prototyped with a 4-bit Count-Min Sketch (`48.73%` vs SIEVE `48.86%` and S3-FIFO `49.42%` on Zipf + 25% scan traces); kept out of core to avoid sketch memory and hashing overhead on every read | **Researched &amp; benchmarked only** |

### Web &amp; HTTP standards compliance

- **RFC 9111 (HTTP Caching) — safety subset only:** `flight-shield/http` bypasses non-`GET`/`HEAD` and `Range` requests, skips non-`2xx`, `206 Partial Content`, `Cache-Control: no-store` / `private`, and `Vary: *` / `Authorization` / `Cookie`, strips `set-cookie` / `set-cookie2`, canonicalizes query parameters by UTF-16 code unit (locale-independent), and preserves protocol-relative leading slashes. It is **not** a full RFC 9111 shared HTTP proxy (no `Age` header, `max-age` directive parsing, or `ETag` / `If-None-Match` conditional revalidation).
- **WHATWG Web Standards &amp; Universal JS:** Relies on standard `Request`, `Response`, `Headers`, `URL`, `URLSearchParams`, `AbortController`, `AbortSignal`, `DOMException`, `structuredClone`, `performance.now`, and `btoa`/`atob`. Uses zero `node:*` imports in `dist/` (verified by `npm run check:universal`); optional `globalThis.Buffer.byteLength` acceleration falls back cleanly to a pure-JS UTF-8 loop on Workers and browsers.
- **Module &amp; Type Parity:** Dual ESM + CJS with matching `.d.ts` / `.d.cts`, `"sideEffects": false`, and `0` runtime dependencies — verified via `publint` and `@arethetypeswrong/cli` across `node10`, `node16` (CJS/ESM), and `bundler`.

</details>

## License

[MIT](./LICENSE) — see [CHANGELOG](./CHANGELOG.md), [Contributing](./CONTRIBUTING.md), [Code of Conduct](./CODE_OF_CONDUCT.md), and [Security](./SECURITY.md).

### Custom `CacheAdapter` recipes: Valkey, Cloudflare KV, Deno KV

These adapters use the same three-method `CacheAdapter<T>` contract. Always persist entries using `pxMs` (`ttlMs + staleTtlMs`), not `envelope.expiry`.

#### Valkey

Valkey is Redis-protocol compatible and can use the existing `createRedisAdapter()` without adding a new adapter or runtime dependency. For an `iovalkey` client compatible with the ioredis API:

```ts
import Valkey from "iovalkey";
import { StampedeShield, createRedisAdapter } from "flight-shield";

const valkey = new Valkey();
const shield = new StampedeShield(
  createRedisAdapter(valkey, { prefix: "app:", mode: "ioredis" }),
);
```

If your client is automatically detected, the explicit `mode` can be omitted. Check your client's API compatibility before using this recipe.

#### Cloudflare KV (`KVNamespace`)

```ts
import type { CacheAdapter } from "flight-shield";

interface ShieldEnvelope<T> {
  value: T;
  deltaMs: number;
  expiry: number;
  staleExpiry: number;
}

function createCloudflareKVAdapter<T>(kv: KVNamespace): CacheAdapter<T> {
  return {
    async get(key) {
      return (await kv.get<ShieldEnvelope<T>>(key, "json")) ?? undefined;
    },
    async set(key, envelope, pxMs) {
      if (!Number.isFinite(pxMs) || pxMs <= 0) return this.delete(key);
      await kv.put(key, JSON.stringify(envelope), {
        expirationTtl: Math.max(60, Math.ceil(pxMs / 1000)),
      });
    },
    async delete(key) {
      await kv.delete(key);
    },
  };
}
```

**Important:** Cloudflare KV's `expirationTtl` is measured in seconds and has a 60-second minimum. KV is eventually consistent, so a recently written or deleted value may not be immediately visible everywhere. `StampedeShield` checks `envelope.expiry` and `envelope.staleExpiry` in milliseconds; use `waitUntil` to keep background refreshes alive in Workers.

#### Deno KV (`Deno.openKv()`)

```ts
import type { CacheAdapter } from "flight-shield";

interface ShieldEnvelope<T> {
  value: T;
  deltaMs: number;
  expiry: number;
  staleExpiry: number;
}

function createDenoKVAdapter<T>(
  kv: Deno.Kv,
  prefix = "flight-shield",
): CacheAdapter<T> {
  return {
    async get(key) {
      return (await kv.get<ShieldEnvelope<T>>([prefix, key])).value ?? undefined;
    },
    async set(key, envelope, pxMs) {
      if (!Number.isFinite(pxMs) || pxMs <= 0) return this.delete(key);
      await kv.set([prefix, key], envelope, { expireIn: Math.ceil(pxMs) });
    },
    async delete(key) {
      await kv.delete([prefix, key]);
    },
  };
}
```

Both custom adapters preserve the full stale-serving window by using `pxMs`. Non-positive or invalid TTL values delete the entry instead of persisting it.
