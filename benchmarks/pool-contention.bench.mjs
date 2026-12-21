// pool-contention.bench.mjs — zero-dep bounded DB connection pool contention benchmark.
// Models a finite Postgres pool (maxConnections: 10, acquireTimeoutMs: 150) + Redis L2 RTT (2ms)
// under a 200-caller concurrent spike.
import {
  createRedisAdapter,
  MemoryCacheAdapter,
  SingleFlight,
  StampedeShield,
  TieredCacheAdapter,
} from '../dist/index.js';

const CONCURRENT_CALLERS = 200;
const POOL_MAX_CONNECTIONS = 10;
const POOL_ACQUIRE_TIMEOUT_MS = 150;
const DB_QUERY_LATENCY_MS = 25;
const REDIS_RTT_MS = 2;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

function createBoundedPool(maxConnections, queryLatencyMs, acquireTimeoutMs) {
  let active = 0;
  let executions = 0;
  let timeouts = 0;
  let totalWaitMs = 0;
  const queue = [];

  const runNext = () => {
    while (active < maxConnections && queue.length > 0) {
      const job = queue.shift();
      clearTimeout(job.timer);
      active += 1;
      totalWaitMs += performance.now() - job.enqueuedAt;
      executions += 1;
      sleep(queryLatencyMs).then(() => {
        active -= 1;
        job.resolve({ id: 'product-42', price: 4900, updatedAt: executions });
        runNext();
      });
    }
  };

  return {
    get executions() { return executions; },
    get timeouts() { return timeouts; },
    get avgWaitMs() { return executions === 0 ? 0 : totalWaitMs / executions; },
    query() {
      return new Promise((resolve, reject) => {
        const enqueuedAt = performance.now();
        const job = {
          enqueuedAt,
          resolve,
          timer: setTimeout(() => {
            const idx = queue.indexOf(job);
            if (idx !== -1) queue.splice(idx, 1);
            timeouts += 1;
            reject(new Error('EPOOLTIMEOUT: connection pool exhausted'));
          }, acquireTimeoutMs),
        };
        queue.push(job);
        runNext();
      });
    },
  };
}

function createSimulatedRedis(rttMs) {
  const store = new Map();
  let reads = 0;
  return {
    get reads() { return reads; },
    client: {
      async get(key) {
        reads += 1;
        await sleep(rttMs);
        return store.get(key) ?? null;
      },
      async set(key, value) {
        await sleep(rttMs);
        store.set(key, value);
        return 'OK';
      },
      async del(key) {
        await sleep(rttMs);
        return store.delete(key) ? 1 : 0;
      },
    },
  };
}

async function runBurst(name, executeCaller, extras = () => ({})) {
  const latencies = [];
  const startedAt = performance.now();
  const settled = await Promise.allSettled(
    Array.from({ length: CONCURRENT_CALLERS }, async () => {
      const t0 = performance.now();
      try {
        return await executeCaller();
      } finally {
        latencies.push(performance.now() - t0);
      }
    }),
  );
  const wallMs = performance.now() - startedAt;
  latencies.sort((a, b) => a - b);
  const failures = settled.filter((r) => r.status === 'rejected').length;

  return {
    name,
    wallMs,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
    failures,
    ...extras(),
  };
}

// 1. Unguarded pool calls
const pool1 = createBoundedPool(POOL_MAX_CONNECTIONS, DB_QUERY_LATENCY_MS, POOL_ACQUIRE_TIMEOUT_MS);
const unguarded = await runBurst(
  'Unguarded pool',
  () => pool1.query(),
  () => ({ dbQueries: pool1.executions, avgWaitMs: pool1.avgWaitMs, redisReads: 0 }),
);

// 2. SingleFlight coalescing
const pool2 = createBoundedPool(POOL_MAX_CONNECTIONS, DB_QUERY_LATENCY_MS, POOL_ACQUIRE_TIMEOUT_MS);
const sf = new SingleFlight();
const coalesced = await runBurst(
  'SingleFlight',
  () => sf.do('product:42', () => pool2.query()),
  () => ({ dbQueries: pool2.executions, avgWaitMs: pool2.avgWaitMs, redisReads: 0 }),
);

// 3. StampedeShield SWR + softPurge (post-mutation burst on stale entry)
const pool3 = createBoundedPool(POOL_MAX_CONNECTIONS, DB_QUERY_LATENCY_MS, POOL_ACQUIRE_TIMEOUT_MS);
const redis3 = createSimulatedRedis(REDIS_RTT_MS);
const shieldSwr = new StampedeShield(createRedisAdapter(redis3.client, { prefix: 'swr:' }));
await shieldSwr.getOrSet('product:42', () => pool3.query(), { ttlMs: 30_000, staleTtlMs: 120_000, beta: 0 });
await shieldSwr.softPurge('product:42');
const dbBeforeBurst3 = pool3.executions;
const redisBeforeBurst3 = redis3.reads;
const bgPromises3 = [];
const swrBurst = await runBurst(
  'StampedeShield SWR (post-softPurge)',
  () =>
    shieldSwr.getOrSet('product:42', () => pool3.query(), {
      ttlMs: 30_000,
      staleTtlMs: 120_000,
      beta: 0,
      waitUntil: (p) => bgPromises3.push(p),
    }),
  () => ({
    dbQueries: pool3.executions - dbBeforeBurst3,
    avgWaitMs: pool3.avgWaitMs,
    redisReads: redis3.reads - redisBeforeBurst3,
  }),
);
await Promise.all(bgPromises3);

// 4. StampedeShield + TieredCacheAdapter (L1 Memory + Redis L2) hot read burst
const pool4 = createBoundedPool(POOL_MAX_CONNECTIONS, DB_QUERY_LATENCY_MS, POOL_ACQUIRE_TIMEOUT_MS);
const redis4 = createSimulatedRedis(REDIS_RTT_MS);
const shieldTiered = new StampedeShield(
  new TieredCacheAdapter({
    l1: new MemoryCacheAdapter({ maxEntries: 500, maxBytes: 1024 * 1024 }),
    l2: createRedisAdapter(redis4.client, { prefix: 'tier:' }),
    l1TtlCapMs: 30_000,
  }),
);
await shieldTiered.getOrSet('product:42', () => pool4.query(), { ttlMs: 30_000, staleTtlMs: 120_000, beta: 0 });
const dbBeforeBurst4 = pool4.executions;
const redisBeforeBurst4 = redis4.reads;
const tieredBurst = await runBurst(
  'TieredCacheAdapter (L1 + Redis L2)',
  () => shieldTiered.getOrSet('product:42', () => pool4.query(), { ttlMs: 30_000, staleTtlMs: 120_000, beta: 0 }),
  () => ({
    dbQueries: pool4.executions - dbBeforeBurst4,
    avgWaitMs: pool4.avgWaitMs,
    redisReads: redis4.reads - redisBeforeBurst4,
  }),
);

console.log(
  `Pool contention benchmark — ${CONCURRENT_CALLERS} concurrent callers, DB pool max=${POOL_MAX_CONNECTIONS}, query=${DB_QUERY_LATENCY_MS}ms, acquireTimeout=${POOL_ACQUIRE_TIMEOUT_MS}ms, Redis RTT=${REDIS_RTT_MS}ms\n`,
);
console.log('| Strategy | DB queries | Redis L2 reads | Failures | Avg wait | p50 | p95 | p99 | Wall |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const r of [unguarded, coalesced, swrBurst, tieredBurst]) {
  console.log(
    `| ${r.name} | ${r.dbQueries} | ${r.redisReads} | ${r.failures} | ${r.avgWaitMs.toFixed(1)} ms | ${r.p50.toFixed(2)} ms | ${r.p95.toFixed(2)} ms | ${r.p99.toFixed(2)} ms | ${r.wallMs.toFixed(2)} ms |`,
  );
}
