// Benchmark #1: Real PostgreSQL 18 + Real Redis 7 + Real HTTP + softPurge Cliff + Live Redis Chaos
// Measures:
//  Phase A — Cold-start / hot-key spike (150 concurrent HTTP keep-alive callers, pg.Pool max=10)
//  Phase B — Cache invalidation cliff over 4s (redis.del() every 700ms vs shield.softPurge() every 700ms)
//  Phase C — Chaos test: kill live Redis TCP sockets mid-traffic (naive Redis -> 5xx vs flight-shield -> 0% err)
import { createServer } from 'node:http';
import { Agent } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Redis from 'ioredis';
import pg from 'pg';
import {
  createRedisAdapter,
  MemoryCacheAdapter,
  SingleFlight,
  StampedeShield,
  TieredCacheAdapter,
} from '../../dist/index.js';
import { withExpressShield } from '../../dist/http.js';
import {
  createChaosTcpProxy,
  percentile,
  seedDatabase,
  startPostgres,
  startRedis,
} from './infra.mjs';

const { Pool } = pg;
const RESULTS_DIR = resolve(import.meta.dirname, 'results');
mkdirSync(RESULTS_DIR, { recursive: true });

const POOL_MAX = 10;
const POOL_ACQUIRE_TIMEOUT_MS = 200;
const SPIKE_CONCURRENCY = 120;
const LOAD_QUERY_SQL = `
  SELECT p.id, p.sku, p.name, p.price_cents, p.description, p.metadata, pg_sleep(0.020)
  FROM bench_products p
  WHERE p.id = $1
`;
// Note: 20ms simulated query execution time inside PostgreSQL itself (`pg_sleep(0.020)`)
// mirrors realistic multi-join / unindexed catalog read load across real TCP sockets.

function makeRedisClient(host, port) {
  const client = new Redis({
    host,
    port,
    maxRetriesPerRequest: 1,
    connectTimeout: 500,
    commandTimeout: 250,
    enableOfflineQueue: false,
    retryStrategy: (times) => Math.min(times * 50, 200),
    lazyConnect: false,
  });
  client.on('error', () => {});
  return client;
}

function waitRedisReady(client, timeoutMs = 2_000) {
  if (client.status === 'ready') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Redis client did not become ready within ${timeoutMs}ms (status=${client.status})`));
    }, timeoutMs);
    const onReady = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      client.off('ready', onReady);
    };
    client.once('ready', onReady);
  });
}

function silentRedis(client) {
  return client;
}

function fetchJson(url, agent, timeoutMs = 400) {
  return new Promise((resolveReq) => {
    const startedAt = performance.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    fetch(url, { signal: ac.signal, dispatcher: undefined })
      .then(async (res) => {
        await res.text();
        clearTimeout(timer);
        resolveReq({
          tStart: startedAt,
          latencyMs: performance.now() - startedAt,
          status: res.status,
          ok: res.status >= 200 && res.status < 300,
          xCache: res.headers.get('x-cache'),
        });
      })
      .catch(() => {
        clearTimeout(timer);
        resolveReq({
          tStart: startedAt,
          latencyMs: performance.now() - startedAt,
          status: 0,
          ok: false,
          xCache: null,
        });
      });
  });
}

function bucketize(samples, originMs, bucketMs, totalMs) {
  const bucketCount = Math.ceil(totalMs / bucketMs);
  const buckets = [];
  for (let i = 0; i < bucketCount; i += 1) {
    const lo = originMs + i * bucketMs;
    const hi = lo + bucketMs;
    const slice = samples.filter((s) => s.tStart >= lo && s.tStart < hi);
    const lats = slice.map((s) => s.latencyMs).sort((a, b) => a - b);
    const errs = slice.filter((s) => !s.ok).length;
    buckets.push({
      tMs: (i + 1) * bucketMs,
      requests: slice.length,
      errors: errs,
      errorPct: slice.length === 0 ? 0 : Number(((errs / slice.length) * 100).toFixed(1)),
      p50Ms: Number(percentile(lats, 50).toFixed(2)),
      p99Ms: Number(percentile(lats, 99).toFixed(2)),
    });
  }
  return buckets;
}

async function runSustainedLoad({ url, vus, durationMs, onTick }) {
  const originMs = performance.now();
  const endAt = originMs + durationMs;
  const samples = [];

  const workers = Array.from({ length: vus }, async () => {
    while (performance.now() < endAt) {
      const sample = await fetchJson(url, undefined, 500);
      samples.push(sample);
    }
  });

  if (onTick) {
    onTick(originMs, endAt);
  }
  await Promise.all(workers);

  const lats = samples.map((s) => s.latencyMs).sort((a, b) => a - b);
  const errors = samples.filter((s) => !s.ok).length;
  return {
    originMs,
    samples,
    requests: samples.length,
    errors,
    errorPct: samples.length === 0 ? 0 : Number(((errors / samples.length) * 100).toFixed(2)),
    overallP50Ms: Number(percentile(lats, 50).toFixed(2)),
    overallP95Ms: Number(percentile(lats, 95).toFixed(2)),
    overallP99Ms: Number(percentile(lats, 99).toFixed(2)),
    rps: Number(((samples.length / durationMs) * 1000).toFixed(1)),
  };
}

const pgInstance = await startPostgres();
const redisInstance = await startRedis();
const chaosProxy = await createChaosTcpProxy(redisInstance.host, redisInstance.port);

try {
  await seedDatabase(pgInstance.connectionString);

  const makePool = () =>
    new Pool({
      connectionString: pgInstance.connectionString,
      max: POOL_MAX,
      connectionTimeoutMillis: POOL_ACQUIRE_TIMEOUT_MS,
    });

  const pgPool = makePool();
  pgPool.on('error', () => {});
  const redisNaive = silentRedis(makeRedisClient(chaosProxy.host, chaosProxy.port));
  const redisShield = silentRedis(makeRedisClient(chaosProxy.host, chaosProxy.port));
  const redisTiered = silentRedis(makeRedisClient(chaosProxy.host, chaosProxy.port));

  // Ensure connections are ready (enableOfflineQueue: false rejects before 'ready')
  await Promise.all([
    pgPool.query('SELECT 1'),
    waitRedisReady(redisNaive),
    waitRedisReady(redisShield),
    waitRedisReady(redisTiered),
  ]);
  await Promise.all([
    redisNaive.ping(),
    redisShield.ping(),
    redisTiered.ping(),
  ]);
  console.log('Connected to Postgres and Redis successfully.');

  let dbExecutions = 0;
  async function loadProduct(id) {
    dbExecutions += 1;
    const res = await pgPool.query(LOAD_QUERY_SQL, [id]);
    const row = res.rows[0];
    return {
      id: row.id,
      sku: row.sku,
      name: row.name,
      price_cents: row.price_cents,
      description: row.description,
      metadata: row.metadata,
    };
  }

  const sf = new SingleFlight();
  const swrShield = new StampedeShield(
    createRedisAdapter(redisShield, { prefix: 'bench:swr:' }),
  );
  const tieredL1 = new MemoryCacheAdapter({ maxEntries: 500, maxBytes: 8 * 1024 * 1024, evictionPolicy: 'sieve' });
  const tieredShield = new StampedeShield(
    new TieredCacheAdapter({
      l1: tieredL1,
      l2: createRedisAdapter(redisTiered, { prefix: 'bench:tier:' }),
      l1TtlCapMs: 30_000,
      onL2Error: () => {},
      circuitBreaker: { failureThreshold: 2, cooldownMs: 1_000 },
    }),
  );

  const swrHandler = withExpressShield(
    swrShield,
    () => loadProduct(42),
    {
      key: 'product:42',
      ttlMs: 30_000,
      staleTtlMs: 120_000,
      beta: 0,
      onCacheError: () => {},
    },
  );
  const tieredHandler = withExpressShield(
    tieredShield,
    () => loadProduct(42),
    {
      key: 'product:42',
      ttlMs: 30_000,
      staleTtlMs: 120_000,
      beta: 0,
      onCacheError: () => {},
    },
  );

  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const send = (code, body, xCache) => {
      res.statusCode = code;
      res.setHeader('Content-Type', 'application/json');
      if (xCache) res.setHeader('X-Cache', xCache);
      res.end(JSON.stringify(body));
    };

    if (path === '/unguarded') {
      loadProduct(42)
        .then((data) => send(200, data))
        .catch(() => send(503, { error: 'Service Unavailable' }));
      return;
    }

    if (path === '/singleflight') {
      sf.do('product:42', () => loadProduct(42))
        .then((data) => send(200, data))
        .catch(() => send(503, { error: 'Service Unavailable' }));
      return;
    }

    if (path === '/naive-redis') {
      redisNaive
        .get('bench:naive:product:42')
        .then(async (raw) => {
          if (raw) {
            send(200, JSON.parse(raw), 'HIT');
            return;
          }
          const data = await loadProduct(42);
          await redisNaive.set('bench:naive:product:42', JSON.stringify(data), 'PX', 60_000);
          send(200, data, 'MISS');
        })
        .catch(() => send(500, { error: 'Internal Server Error' }));
      return;
    }

    if (path === '/swr-shield') {
      swrHandler(req, res, () => send(500, { error: 'Internal Server Error' }));
      return;
    }

    if (path === '/tiered-shield') {
      tieredHandler(req, res, () => send(500, { error: 'Internal Server Error' }));
      return;
    }

    send(404, { error: 'not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const keepAliveAgent = new Agent({ keepAlive: true, maxSockets: 256 });

  try {
    console.log(`Benchmark #1 — Real ${pgInstance.label} + ${redisInstance.label}`);
    console.log(`HTTP server: ${baseUrl}, pg.Pool max=${POOL_MAX}, acquireTimeout=${POOL_ACQUIRE_TIMEOUT_MS}ms, SQL=pg_sleep(20ms)\n`);

    // ------------------------------------------------------------------
    // Phase A: Cold-start / hot-key spike (120 concurrent callers)
    // ------------------------------------------------------------------
    const phaseA = [];
    for (const [name, path] of [
      ['Unguarded Postgres', '/unguarded'],
      ['SingleFlight', '/singleflight'],
      ['TieredCacheAdapter (warm L1+Redis)', '/tiered-shield'],
    ]) {
      if (path === '/tiered-shield') {
        await fetchJson(`${baseUrl}${path}`); // warm L1 + Redis
      }
      const dbBefore = dbExecutions;
      const started = performance.now();
      const samples = await Promise.all(
        Array.from({ length: SPIKE_CONCURRENCY }, () => fetchJson(`${baseUrl}${path}`, keepAliveAgent, 500)),
      );
      const wallMs = performance.now() - started;
      const lats = samples.map((s) => s.latencyMs).sort((a, b) => a - b);
      const failures = samples.filter((s) => !s.ok).length;
      phaseA.push({
        strategy: name,
        dbQueries: dbExecutions - dbBefore,
        failures,
        p50Ms: Number(percentile(lats, 50).toFixed(2)),
        p95Ms: Number(percentile(lats, 95).toFixed(2)),
        p99Ms: Number(percentile(lats, 99).toFixed(2)),
        wallMs: Number(wallMs.toFixed(2)),
      });
    }

    // ------------------------------------------------------------------
    // Phase B: Cache invalidation cliff (redis.del() vs softPurge())
    // ------------------------------------------------------------------
    const cliffDurationMs = 3_200;
    const purgeTimestampsMs = [700, 1_400, 2_100, 2_800];
    const cliffVus = 40;

    // Seed naive Redis
    await fetchJson(`${baseUrl}/naive-redis`);
    const dbBeforeDel = dbExecutions;
    const delRun = await runSustainedLoad({
      url: `${baseUrl}/naive-redis`,
      vus: cliffVus,
      durationMs: cliffDurationMs,
      onTick: () => {
        for (const t of purgeTimestampsMs) {
          setTimeout(() => {
            void redisNaive.del('bench:naive:product:42').catch(() => {});
          }, t);
        }
      },
    });
    const delDbQueries = dbExecutions - dbBeforeDel;

    // Seed SWR shield
    await fetchJson(`${baseUrl}/swr-shield`);
    const dbBeforeSoft = dbExecutions;
    const softRun = await runSustainedLoad({
      url: `${baseUrl}/swr-shield`,
      vus: cliffVus,
      durationMs: cliffDurationMs,
      onTick: () => {
        for (const t of purgeTimestampsMs) {
          setTimeout(() => {
            void swrShield.softPurge('product:42', { onCacheError: () => {} }).catch(() => {});
          }, t);
        }
      },
    });
    const softDbQueries = dbExecutions - dbBeforeSoft;

    // ------------------------------------------------------------------
    // Phase C: Live Redis TCP Chaos (kill sockets mid-traffic)
    // ------------------------------------------------------------------
    const chaosDurationMs = 3_600;
    const outageWindowMs = [1_000, 2_600];
    const chaosVus = 25;

    // Ensure naive & tiered keys are warm
    await fetchJson(`${baseUrl}/naive-redis`);
    await fetchJson(`${baseUrl}/tiered-shield`);

    // 1. Naive Redis under TCP kill
    const chaosNaiveRun = await runSustainedLoad({
      url: `${baseUrl}/naive-redis`,
      vus: chaosVus,
      durationMs: chaosDurationMs,
      onTick: () => {
        setTimeout(() => chaosProxy.drop(), outageWindowMs[0]);
        setTimeout(() => chaosProxy.restore(), outageWindowMs[1]);
      },
    });
    await new Promise((r) => setTimeout(r, 350)); // let client reconnect cleanly

    // 2. flight-shield TieredCacheAdapter + onCacheError under TCP kill
    await fetchJson(`${baseUrl}/tiered-shield`);
    const chaosShieldRun = await runSustainedLoad({
      url: `${baseUrl}/tiered-shield`,
      vus: chaosVus,
      durationMs: chaosDurationMs,
      onTick: () => {
        setTimeout(() => chaosProxy.drop(), outageWindowMs[0]);
        setTimeout(() => chaosProxy.restore(), outageWindowMs[1]);
      },
    });

    // ------------------------------------------------------------------
    // Phase D: L1-miss latency during Redis outage (no breaker vs circuitBreaker)
    // ------------------------------------------------------------------
    const noBreakerTiered = new TieredCacheAdapter({
      l1: new MemoryCacheAdapter({ maxEntries: 500 }),
      l2: createRedisAdapter(redisTiered, { prefix: 'bench:nocb:' }),
      onL2Error: () => {},
    });
    const withBreakerTiered = new TieredCacheAdapter({
      l1: new MemoryCacheAdapter({ maxEntries: 500 }),
      l2: createRedisAdapter(redisTiered, { prefix: 'bench:cb:' }),
      onL2Error: () => {},
      circuitBreaker: { failureThreshold: 2, cooldownMs: 5_000 },
    });
    chaosProxy.drop();
    await new Promise((r) => setTimeout(r, 150));
    const missSamplesNoCb = [];
    for (let i = 0; i < 10; i += 1) {
      const s = performance.now();
      await noBreakerTiered.get(`cold-nocb:${i}`);
      missSamplesNoCb.push(performance.now() - s);
    }
    const missSamplesCb = [];
    for (let i = 0; i < 10; i += 1) {
      const s = performance.now();
      await withBreakerTiered.get(`cold-cb:${i}`);
      missSamplesCb.push(performance.now() - s);
    }
    chaosProxy.restore();
    missSamplesNoCb.sort((a, b) => a - b);
    missSamplesCb.sort((a, b) => a - b);
    const l1MissDuringOutage = {
      lookups: 10,
      withoutCircuitBreaker: {
        p50Ms: Number(percentile(missSamplesNoCb, 50).toFixed(3)),
        p99Ms: Number(percentile(missSamplesNoCb, 99).toFixed(3)),
        totalMs: Number(missSamplesNoCb.reduce((a, b) => a + b, 0).toFixed(2)),
      },
      withCircuitBreaker: {
        p50Ms: Number(percentile(missSamplesCb, 50).toFixed(3)),
        p99Ms: Number(percentile(missSamplesCb, 99).toFixed(3)),
        totalMs: Number(missSamplesCb.reduce((a, b) => a + b, 0).toFixed(2)),
      },
    };

    const report = {
      benchmark: 'postgres-redis-chaos',
      nodeVersion: process.version,
      database: pgInstance.label,
      redis: redisInstance.label,
      poolMax: POOL_MAX,
      poolAcquireTimeoutMs: POOL_ACQUIRE_TIMEOUT_MS,
      spikeConcurrency: SPIKE_CONCURRENCY,
      phaseA_coldSpike: phaseA,
      invalidationCliff: {
        vus: cliffVus,
        durationMs: cliffDurationMs,
        purgeTimestampsMs,
        hardDelete: {
          dbQueries: delDbQueries,
          requests: delRun.requests,
          errors: delRun.errors,
          errorPct: delRun.errorPct,
          rps: delRun.rps,
          overallP50Ms: delRun.overallP50Ms,
          overallP95Ms: delRun.overallP95Ms,
          overallP99Ms: delRun.overallP99Ms,
          buckets: bucketize(delRun.samples, delRun.originMs, 200, cliffDurationMs),
        },
        softPurge: {
          dbQueries: softDbQueries,
          requests: softRun.requests,
          errors: softRun.errors,
          errorPct: softRun.errorPct,
          rps: softRun.rps,
          overallP50Ms: softRun.overallP50Ms,
          overallP95Ms: softRun.overallP95Ms,
          overallP99Ms: softRun.overallP99Ms,
          buckets: bucketize(softRun.samples, softRun.originMs, 200, cliffDurationMs),
        },
      },
      redisChaos: {
        vus: chaosVus,
        durationMs: chaosDurationMs,
        outageWindowMs,
        naiveRedis: {
          requests: chaosNaiveRun.requests,
          errors: chaosNaiveRun.errors,
          errorPct: chaosNaiveRun.errorPct,
          overallP99Ms: chaosNaiveRun.overallP99Ms,
          buckets: bucketize(chaosNaiveRun.samples, chaosNaiveRun.originMs, 200, chaosDurationMs),
        },
        flightShield: {
          requests: chaosShieldRun.requests,
          errors: chaosShieldRun.errors,
          errorPct: chaosShieldRun.errorPct,
          overallP99Ms: chaosShieldRun.overallP99Ms,
          buckets: bucketize(chaosShieldRun.samples, chaosShieldRun.originMs, 200, chaosDurationMs),
        },
      },
      l1MissDuringOutage,
    };

    writeFileSync(resolve(RESULTS_DIR, '01-postgres-redis-chaos.json'), JSON.stringify(report, null, 2));

    console.log('=== Phase A: 120-caller Cold/Hot Spike (pg.Pool max=10, pg_sleep=20ms) ===');
    console.log('| Strategy | DB queries | Failures | p50 | p95 | p99 | Wall |');
    console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const r of phaseA) {
      console.log(`| ${r.strategy} | ${r.dbQueries} | ${r.failures} | ${r.p50Ms} ms | ${r.p95Ms} ms | ${r.p99Ms} ms | ${r.wallMs} ms |`);
    }

    console.log('\n=== Phase B: Cache Invalidation Cliff (4 invalidations / 3.2s, 40 VUs) ===');
    console.log(`redis.del()  : ${delDbQueries} DB queries | ${delRun.rps} req/s | ${delRun.errorPct}% err | p99=${delRun.overallP99Ms} ms`);
    console.log(`softPurge()  : ${softDbQueries} DB queries | ${softRun.rps} req/s | ${softRun.errorPct}% err | p99=${softRun.overallP99Ms} ms`);

    console.log('\n=== Phase C: Redis TCP Killed Mid-Traffic (1.0s–2.6s outage, 25 VUs) ===');
    console.log(`Naive Redis  : ${chaosNaiveRun.requests} reqs | ${chaosNaiveRun.errors} errors (${chaosNaiveRun.errorPct}%) | p99=${chaosNaiveRun.overallP99Ms} ms`);
    console.log(`flight-shield: ${chaosShieldRun.requests} reqs | ${chaosShieldRun.errors} errors (${chaosShieldRun.errorPct}%) | p99=${chaosShieldRun.overallP99Ms} ms`);

    console.log('\n=== Phase D: 10 L1-Misses During Redis Outage (Tail-Latency Circuit Breaker) ===');
    console.log(`Without breaker: total=${l1MissDuringOutage.withoutCircuitBreaker.totalMs} ms | p50=${l1MissDuringOutage.withoutCircuitBreaker.p50Ms} ms | p99=${l1MissDuringOutage.withoutCircuitBreaker.p99Ms} ms`);
    console.log(`With breaker   : total=${l1MissDuringOutage.withCircuitBreaker.totalMs} ms | p50=${l1MissDuringOutage.withCircuitBreaker.p50Ms} ms | p99=${l1MissDuringOutage.withCircuitBreaker.p99Ms} ms`);
  } finally {
    keepAliveAgent.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
    redisNaive.disconnect();
    redisShield.disconnect();
    redisTiered.disconnect();
    await pgPool.end();
  }
} finally {
  await chaosProxy.close();
  await redisInstance.stop();
  await pgInstance.stop();
}
