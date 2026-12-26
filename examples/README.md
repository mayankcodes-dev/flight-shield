# `flight-shield` Examples

Run any example locally after building the package:

```sh
npm run build
node examples/01-thundering-herd-demo.mjs
node examples/02-swr-xfetch-and-soft-purge.mjs
node examples/03-n-plus-one-batching.mjs
node examples/04-redis-fail-open-and-meta.mjs
node examples/05-http-server-redis.mjs
node examples/06-tiered-cache-and-stats.mjs
node examples/07-edge-web-and-hono.mjs
node examples/08-express-fastify-and-abort.mjs
```

## Included Scripts

| Script | Demonstrates |
|---|---|
| [01-thundering-herd-demo.mjs](./01-thundering-herd-demo.mjs) | `singleFlight.doWithMeta()` collapsing 200 concurrent callers into 1 DB call + `clone: true` isolation |
| [02-swr-xfetch-and-soft-purge.mjs](./02-swr-xfetch-and-soft-purge.mjs) | `StampedeShield` dynamic `ttlMs`, `shouldCache`, `softPurge()`, and `waitUntil` |
| [03-n-plus-one-batching.mjs](./03-n-plus-one-batching.mjs) | `BatchFlight` deduplicating N+1 loads into 1 batched `Map` lookup with partial missing keys |
| [04-redis-fail-open-and-meta.mjs](./04-redis-fail-open-and-meta.mjs) | `createRedisAdapter()` + fail-open `onCacheError` fallback + `getOrSetWithMeta()` telemetry |
| [05-http-server-redis.mjs](./05-http-server-redis.mjs) | `flight-shield/http` + loopback `node:http` + `createRedisAdapter()` + `X-Cache` headers + `PATCH` `softPurge()` + fail-open Redis outage |
| [06-tiered-cache-and-stats.mjs](./06-tiered-cache-and-stats.mjs) | `TieredCacheAdapter` (L1 `MemoryCacheAdapter` with `maxBytes` + L2 Redis) + `softTimeoutMs` + `getStats()` |
| [07-edge-web-and-hono.mjs](./07-edge-web-and-hono.mjs) | Worker and Hono handlers serving stale responses while `waitUntil` tracks a tiered cache refresh |
| [08-express-fastify-and-abort.mjs](./08-express-fastify-and-abort.mjs) | `createHttpShield()` shared defaults across Express and Fastify routes (`MISS` -> `FRESH`), plus one caller aborting mid-request without aborting the shared load or the other caller |

See the main [README](../README.md#reference) for full Next.js App Router (`unstable_after`), Cloudflare Workers (`ctx.waitUntil`), Hono, Express, Fastify, Bun, Deno, and GraphQL context patterns.
