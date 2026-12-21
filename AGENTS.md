# AGENTS.md — flight-shield

Machine-readable guide for AI coding assistants using `flight-shield` (universal JS/TS: Node.js >= 20, Bun, Deno, Cloudflare Workers, Vercel Edge).

## Package Summary

`flight-shield` is a zero-dependency universal TypeScript toolkit (ESM + CJS dual build with `.d.ts` and `.d.cts` type parity, zero Node-only imports in `dist/`) preventing redundant upstream calls across two entrypoints:

### Main entrypoint: `flight-shield`

| Export | Kind | Purpose | Use when |
|---|---|---|---|
| `singleFlight` / `defaultSingleFlight` / `SingleFlight` | Value / Class | Deduplicate concurrent calls by string key + `getStats()`/`resetStats()` | Multiple callers invoke the same read concurrently with identical parameters |
| `StampedeShield` + `MemoryCacheAdapter` + `TieredCacheAdapter` + `createRedisAdapter` | Classes / Function | SWR + XFetch + `softTimeoutMs` + byte-budget LRU (`maxBytes`/`sizeOf`) + L1/L2 tiering + 2-line Redis adapter + `getStats()`/`resetStats()` | Caching read results where stale data may be served during background refresh |
| `BatchFlight` | Class | Micro-batch uncoordinated `.load(key)` calls with `maxConcurrentBatches` FIFO cap | Resolving N+1 lookup patterns across independent handlers/resolvers |
| `serializeKey` | Function | Canonical, type-tagged key stringification | Building deterministic keys from nested objects, Sets, Maps, BigInts, Dates, RegExps |

### HTTP subpath entrypoint: `flight-shield/http`

| Export | Kind | Purpose |
|---|---|---|
| `createHttpShield` | Function | Bind a `StampedeShield` and shared route defaults (`ttlMs`, `staleTtlMs`, `softTimeoutMs`, `onCacheError`, `waitUntil`, `headerName`, `debugHeaders`) once |
| `withWebShield` | Function | Wrap Web Standard `(request: Request, ...args) => Promise<Response>` handlers (Next.js App Router, Cloudflare Workers, Bun.serve, Deno.serve) with JSON-serializable snapshots, `request.signal`, auto-detected `ctx.waitUntil`, and `X-Cache` |
| `withHonoShield` | Function | Hono-compatible middleware with safe `c.executionCtx` detection and `X-Cache` |
| `withExpressShield` | Function | Express/Connect `(req, res, next)` wrapper with `res.on('close')` disconnect abort and `X-Cache` |
| `withFastifyShield` | Function | Fastify `(req, reply)` wrapper with raw close disconnect abort and `X-Cache` |
| `defaultHttpKey` | Function | Canonical `${METHOD}:${origin}${pathname}?sortedParams` cache key |

## Patterns

### 1. Concurrent read deduplication (`SingleFlight`)

```ts
import { singleFlight } from "flight-shield";

const user = await singleFlight.do(
  `user:${id}`,
  (signal) => db.getUser(id, signal),
  { timeoutMs: 2_000, clone: true, signal: req.signal },
);

const stats = singleFlight.getStats(); // { totalCalls, executedFlights, coalescedCalls, errors }
```

### 2. Tiered L1 + Redis L2 `StampedeShield` with `maxBytes`, `softTimeoutMs`, and `softPurge`

```ts
import {
  StampedeShield,
  TieredCacheAdapter,
  MemoryCacheAdapter,
  createRedisAdapter,
} from "flight-shield";

const shield = new StampedeShield<Resource | null>(
  new TieredCacheAdapter({
    l1: new MemoryCacheAdapter({ maxEntries: 1_000, maxBytes: 16 * 1024 * 1024 }),
    l2: createRedisAdapter(redisClient, { prefix: "app:" }),
    l1TtlCapMs: 30_000,
    onL2Error: (err, op, key) => logger.warn({ err, op, key }),
  }),
);

const data = await shield.getOrSet(
  `resource:${id}`,
  (signal) => fetchResource(id, signal),
  {
    ttlMs: (val) => (val === null ? 5_000 : 60_000),
    staleTtlMs: 300_000,
    softTimeoutMs: 150, // wait up to 150ms on stale refresh, then serve stale + keep refreshing
    beta: 1,
    shouldCache: (val) => val !== null,
    clone: true,
    waitUntil: ctx.waitUntil.bind(ctx),
    onCacheError: (err, op, key) => logger.warn({ err, op, key }),
    onBackgroundError: (err, key) => logger.warn({ err, key }),
  },
);

await shield.softPurge(`resource:${id}`);
const cacheStats = shield.getStats(); // { freshHits, staleHits, misses, backgroundRefreshes, backgroundErrors, cacheErrors, hitRatio }
```

### 3. 3-line HTTP route protection (`flight-shield/http`)

```ts
import { StampedeShield, MemoryCacheAdapter } from "flight-shield";
import { withWebShield, withHonoShield, withExpressShield, withFastifyShield } from "flight-shield/http";

const shield = new StampedeShield(new MemoryCacheAdapter());

// Next.js App Router / Cloudflare Workers / Bun.serve / Deno.serve
export const GET = withWebShield(shield, (req) => fetchProductResponse(req), {
  ttlMs: 30_000,
  staleTtlMs: 120_000,
  onCacheError: (err, op, key) => logger.warn({ err, op, key }),
});

// Hono
app.get("/products/:id", withHonoShield(shield, { ttlMs: 30_000, staleTtlMs: 120_000 }), (c) =>
  c.json({ id: c.req.param("id") }),
);

// Express
app.get("/products/:id", withExpressShield(shield, (req, signal) => db.getProduct(req.params.id, signal), {
  ttlMs: 30_000,
  staleTtlMs: 120_000,
}));

// Fastify
fastify.get("/products/:id", withFastifyShield(shield, (req, signal) => db.getProduct(req.params.id, signal), {
  ttlMs: 30_000,
  staleTtlMs: 120_000,
}));
```

### 4. N+1 batching (`BatchFlight`)

```ts
import { BatchFlight } from "flight-shield";

const userLoader = new BatchFlight<number, User>(
  (ids, signal) => db.query("SELECT * FROM users WHERE id = ANY($1)", [ids], { signal }),
  { maxBatchSize: 100, maxConcurrentBatches: 4, maxWindowMs: 10 },
);

const user = await userLoader.load(userId);
const results = await userLoader.loadMany([1, 2, 3]); // Array<User | Error>
userLoader.pendingCount;
userLoader.flush();
userLoader.clear();
```

## Exported TypeScript Contracts

```ts
interface SingleFlightStats {
  totalCalls: number;
  executedFlights: number;
  coalescedCalls: number;
  errors: number;
}

interface ShieldStats {
  freshHits: number;
  staleHits: number;
  misses: number;
  backgroundRefreshes: number;
  backgroundErrors: number;
  cacheErrors: number;
  hitRatio: number;
}

interface MemoryCacheAdapterOptions<T> {
  maxEntries?: number;
  maxBytes?: number;
  sizeOf?: (value: T, key: string) => number;
}

interface TieredCacheAdapterOptions<T> {
  l1: CacheAdapter<T>;
  l2: CacheAdapter<T>;
  l1TtlCapMs?: number;
  onL2Error?: (error: unknown, operation: CacheOperation, key: string) => void | Promise<void>;
}

interface ShieldOptions<T> extends FlightOptions<T> {
  ttlMs?: number | ((value: T) => number);
  staleTtlMs?: number;
  softTimeoutMs?: number;
  beta?: number;
  shouldCache?: (value: T) => boolean;
  waitUntil?: (promise: Promise<unknown>) => void;
  onCacheError?: (error: unknown, operation: CacheOperation, key: string) => void | Promise<void>;
  onBackgroundError?: (error: unknown, key: string) => void | Promise<void>;
}

interface BatchOptions<K> {
  maxBatchSize?: number;
  maxConcurrentBatches?: number;
  maxWindowMs?: number;
  keySerializer?: (key: K) => string;
  timeoutMs?: number;
}

type CacheHeaderValue = "FRESH" | "STALE" | "MISS";

interface CachedResponseSnapshot {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  body: string;
  encoding: "utf8" | "base64";
}
```

## Critical Rules for Agents

- Do NOT coalesce write mutations (`INSERT`, `UPDATE`, `DELETE`). `flight-shield/http` bypasses non-`GET`/`HEAD` automatically.
- Use `shield.softPurge(key)` rather than `cache.delete(key)` when `staleTtlMs > 0`.
- Pass `waitUntil` in serverless runtimes (`ctx.waitUntil.bind(ctx)`, Next.js `unstable_after`) — `withWebShield` auto-detects `ctx.waitUntil` from handler args, and `withHonoShield` safely reads `c.executionCtx`.
- Never discard `pxMs` in `CacheAdapter.set(key, envelope, pxMs)`: `pxMs` equals `ttlMs + staleTtlMs`.
- Never cache `set-cookie` or `Cache-Control: private` / `no-store` responses; `flight-shield/http` strips `set-cookie`/`set-cookie2` and skips `private`/`no-store`/non-2xx by default.
- Ensure `BatchFlight` `batchFn` returning an Array preserves exact 1:1 length with the deduplicated `keys` parameter; otherwise return a `Map<K, V | Error>`.
- All coordination is process-local; scope `BatchFlight` per-request when context-dependent and back `StampedeShield` with `createRedisAdapter(...)` or `TieredCacheAdapter` across instances.

## Package Metadata

- **Name:** `flight-shield`
- **Version:** 3.5.0 (unreleased on npm)
- **License:** MIT
- **Runtimes:** Node.js >= 20, Bun, Deno 2, Cloudflare Workers, Vercel Edge
- **Dependencies:** 0 runtime dependencies
- **Repository:** https://github.com/mayankcodes-dev/flight-shield
