// Benchmark #3: Strictly fair head-to-head comparison on identical infra (WSL Redis 7 + Node 26)
// Compares: flight-shield v3.5.0 vs async-cache-dedupe v3.4.0 vs bentocache v1.6.1
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Redis from 'ioredis';
import { createCache as createAcdCache } from 'async-cache-dedupe';
import { BentoCache, bentostore } from 'bentocache';
import { memoryDriver } from 'bentocache/drivers/memory';
import { redisDriver } from 'bentocache/drivers/redis';
import {
  createRedisAdapter,
  MemoryCacheAdapter,
  StampedeShield,
  TieredCacheAdapter,
} from '../../dist/index.js';
import { percentile, startRedis } from './infra.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const RESULTS_DIR = resolve(import.meta.dirname, 'results');
mkdirSync(RESULTS_DIR, { recursive: true });

const PAYLOAD = {
  id: 'prod_42',
  sku: 'SKU-00042',
  name: 'Universal Toolkit',
  price_cents: 4900,
  tags: ['node', 'bun', 'deno', 'edge'],
  meta: { region: 'us-east-1', active: true },
};

const MEM_OPS = 20_000;
const REDIS_OPS = 500;
const HERD_CALLERS = 200;
const HERD_LATENCY_MS = 20;

function readDepMeta(pkgPath) {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  return {
    version: pkg.version,
    runtimeDeps: Object.keys(pkg.dependencies ?? {}).length,
  };
}

async function benchLoop(name, iterations, fn) {
  // Warm up JIT + cache entry
  for (let i = 0; i < 20; i += 1) {
    await fn();
  }
  const lats = [];
  const t0 = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    const s = performance.now();
    await fn();
    lats.push(performance.now() - s);
  }
  const wallMs = performance.now() - t0;
  lats.sort((a, b) => a - b);
  return {
    library: name,
    iterations,
    opsPerSec: Math.round((iterations / wallMs) * 1000),
    p50Ms: Number(percentile(lats, 50).toFixed(4)),
    p99Ms: Number(percentile(lats, 99).toFixed(4)),
    wallMs: Number(wallMs.toFixed(2)),
  };
}

async function benchHerd(name, fn, getDbCount) {
  const before = getDbCount();
  const lats = [];
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: HERD_CALLERS }, async () => {
      const s = performance.now();
      await fn();
      lats.push(performance.now() - s);
    }),
  );
  const wallMs = performance.now() - t0;
  lats.sort((a, b) => a - b);
  return {
    library: name,
    dbCalls: getDbCount() - before,
    p50Ms: Number(percentile(lats, 50).toFixed(2)),
    p99Ms: Number(percentile(lats, 99).toFixed(2)),
    wallMs: Number(wallMs.toFixed(2)),
  };
}

const redisInstance = await startRedis();
const redisA = new Redis({ host: redisInstance.host, port: redisInstance.port });
const redisB = new Redis({ host: redisInstance.host, port: redisInstance.port });
const redisC = new Redis({ host: redisInstance.host, port: redisInstance.port });

try {
  await Promise.all([redisA.ping(), redisB.ping(), redisC.ping()]);
  await redisA.flushdb();

  let dbCounter = 0;
  const loader = async () => {
    dbCounter += 1;
    await new Promise((r) => setTimeout(r, HERD_LATENCY_MS));
    return { ...PAYLOAD };
  };
  const fastLoader = async () => {
    dbCounter += 1;
    return { ...PAYLOAD };
  };

  // --- Package metadata & bundle footprint ---
  const fsMeta = readDepMeta(resolve(ROOT, 'package.json'));
  const acdMeta = readDepMeta(resolve(import.meta.dirname, 'node_modules/async-cache-dedupe/package.json'));
  const bentoMeta = readDepMeta(resolve(import.meta.dirname, 'node_modules/bentocache/package.json'));
  const distBytes = statSync(resolve(ROOT, 'dist/index.js')).size;
  const distHttpBytes = statSync(resolve(ROOT, 'dist/http.js')).size;

  // --- 1. Single-tier Memory hot reads ---
  const fsMem = new StampedeShield(new MemoryCacheAdapter({ maxEntries: 1_000 }));
  await fsMem.getOrSet('k', fastLoader, { ttlMs: 60_000, beta: 0 });

  const fsMemSieve = new StampedeShield(new MemoryCacheAdapter({ maxEntries: 1_000, evictionPolicy: 'sieve' }));
  await fsMemSieve.getOrSet('k', fastLoader, { ttlMs: 60_000, beta: 0 });

  const acdMem = createAcdCache({ ttl: 60, storage: { type: 'memory', options: { size: 1_000 } } });
  acdMem.define('getItem', fastLoader);
  await acdMem.getItem('k');

  const bentoMem = new BentoCache({
    default: 'mem',
    stores: {
      mem: bentostore().useL1Layer(memoryDriver({ maxItems: 1_000, serialize: false })),
    },
  });
  await bentoMem.getOrSet({ key: 'k', ttl: '60s', factory: fastLoader });

  const memoryResults = [
    await benchLoop('flight-shield (Memory, LRU)', MEM_OPS, () => fsMem.getOrSet('k', fastLoader, { ttlMs: 60_000, beta: 0 })),
    await benchLoop('flight-shield (Memory, SIEVE NSDI\'24)', MEM_OPS, () => fsMemSieve.getOrSet('k', fastLoader, { ttlMs: 60_000, beta: 0 })),
    await benchLoop('async-cache-dedupe (Memory)', MEM_OPS, () => acdMem.getItem('k')),
    await benchLoop('bentocache (L1 serialize:false)', MEM_OPS, () => bentoMem.getOrSet({ key: 'k', ttl: '60s', factory: fastLoader })),
  ];

  // --- 2. Single-tier Redis L2 hot reads (real TCP) ---
  const fsRedis = new StampedeShield(createRedisAdapter(redisA, { prefix: 'h2h:fs:' }));
  await fsRedis.getOrSet('k', fastLoader, { ttlMs: 60_000, staleTtlMs: 60_000, beta: 0 });

  const acdRedis = createAcdCache({ ttl: 60, storage: { type: 'redis', options: { client: redisB } } });
  acdRedis.define('getRedisItem', fastLoader);
  await acdRedis.getRedisItem('k');

  const bentoRedis = new BentoCache({
    default: 'redis',
    stores: {
      redis: bentostore({ prefix: 'h2h:bento:' }).useL2Layer(redisDriver({ connection: redisC })),
    },
  });
  await bentoRedis.getOrSet({ key: 'k', ttl: '60s', factory: fastLoader });

  // Also test flight-shield TieredCacheAdapter (LRU & SIEVE L1 + Redis L2) and bentocache L1+L2!
  const fsTiered = new StampedeShield(
    new TieredCacheAdapter({
      l1: new MemoryCacheAdapter({ maxEntries: 1_000 }),
      l2: createRedisAdapter(redisA, { prefix: 'h2h:fstier:' }),
      l1TtlCapMs: 30_000,
    }),
  );
  await fsTiered.getOrSet('k', fastLoader, { ttlMs: 60_000, staleTtlMs: 60_000, beta: 0 });

  const fsTieredSieve = new StampedeShield(
    new TieredCacheAdapter({
      l1: new MemoryCacheAdapter({ maxEntries: 1_000, evictionPolicy: 'sieve' }),
      l2: createRedisAdapter(redisA, { prefix: 'h2h:fstiersieve:' }),
      l1TtlCapMs: 30_000,
    }),
  );
  await fsTieredSieve.getOrSet('k', fastLoader, { ttlMs: 60_000, staleTtlMs: 60_000, beta: 0 });

  const bentoTiered = new BentoCache({
    default: 'tiered',
    stores: {
      tiered: bentostore({ prefix: 'h2h:btier:' })
        .useL1Layer(memoryDriver({ maxItems: 1_000, serialize: false }))
        .useL2Layer(redisDriver({ connection: redisC })),
    },
  });
  await bentoTiered.getOrSet({ key: 'k', ttl: '60s', factory: fastLoader });

  const redisResults = [
    await benchLoop('flight-shield (Redis L2)', REDIS_OPS, () => fsRedis.getOrSet('k', fastLoader, { ttlMs: 60_000, staleTtlMs: 60_000, beta: 0 })),
    await benchLoop('async-cache-dedupe (Redis)', REDIS_OPS, () => acdRedis.getRedisItem('k')),
    await benchLoop('bentocache (Redis L2)', REDIS_OPS, () => bentoRedis.getOrSet({ key: 'k', ttl: '60s', factory: fastLoader })),
  ];

  const tieredResults = [
    await benchLoop('flight-shield (L1 LRU + Redis L2)', MEM_OPS, () => fsTiered.getOrSet('k', fastLoader, { ttlMs: 60_000, staleTtlMs: 60_000, beta: 0 })),
    await benchLoop('flight-shield (L1 SIEVE + Redis L2)', MEM_OPS, () => fsTieredSieve.getOrSet('k', fastLoader, { ttlMs: 60_000, staleTtlMs: 60_000, beta: 0 })),
    await benchLoop('bentocache (L1 + Redis L2)', MEM_OPS, () => bentoTiered.getOrSet({ key: 'k', ttl: '60s', factory: fastLoader })),
  ];

  // --- 4. Eviction Hit Ratio under Zipfian (s=1.0) + 25% one-hit-wonder bot scan pollution ---
  const vocab = 5_000;
  const traceLen = 60_000;
  const cap = 500;
  const weights = new Float64Array(vocab);
  let wSum = 0;
  for (let i = 0; i < vocab; i += 1) { wSum += 1 / (i + 1); weights[i] = wSum; }
  let seed = 123456789;
  const nextRand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const trace = new Array(traceLen);
  for (let i = 0; i < traceLen; i += 1) {
    if ((i & 3) === 0) { trace[i] = `bot:${i}`; continue; }
    const r = nextRand() * wSum;
    let lo = 0; let hi = vocab - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (weights[mid] < r) lo = mid + 1; else hi = mid; }
    trace[i] = `item:${lo}`;
  }
  const measureHitRatio = (policy) => {
    const adapter = new MemoryCacheAdapter({ maxEntries: cap, evictionPolicy: policy });
    const now = Date.now();
    const env = { value: 1, deltaMs: 1, expiry: now + 60_000, staleExpiry: now + 60_000 };
    let hits = 0;
    const t0 = performance.now();
    for (let i = 0; i < trace.length; i += 1) {
      const k = trace[i];
      if (adapter.get(k) !== undefined) hits += 1;
      else adapter.set(k, env, 60_000);
    }
    return {
      policy,
      capacity: cap,
      requests: trace.length,
      hits,
      hitRatioPct: Number(((hits / trace.length) * 100).toFixed(2)),
      wallMs: Number((performance.now() - t0).toFixed(2)),
    };
  };
  const evictionResults = [
    measureHitRatio('lru'),
    measureHitRatio('sieve'),
    measureHitRatio('s3-fifo'),
  ];

  // --- 3. Cold-miss thundering herd (200 concurrent callers, real Redis L2) ---
  acdRedis.define('getHerdItem', loader);
  const herdResults = [
    await benchHerd('flight-shield (Redis L2)', () => fsRedis.getOrSet('herd-fs', loader, { ttlMs: 60_000, staleTtlMs: 60_000 }), () => dbCounter),
    await benchHerd('async-cache-dedupe (Redis)', () => acdRedis.getHerdItem('herd-acd'), () => dbCounter),
    await benchHerd('bentocache (Redis L2)', () => bentoRedis.getOrSet({ key: 'herd-bento', ttl: '60s', factory: loader }), () => dbCounter),
  ];

  // Note: bentocache RedisDriver creates duplicate internal connections; disconnect cleanly.
  await Promise.allSettled([
    bentoMem.disconnectAll(),
    bentoRedis.disconnectAll(),
    bentoTiered.disconnectAll(),
  ]);

  const report = {
    benchmark: 'head-to-head',
    nodeVersion: process.version,
    redis: redisInstance.label,
    packages: [
      { name: 'flight-shield', ...fsMeta, esmBundleBytes: distBytes, httpSubpathBytes: distHttpBytes },
      { name: 'async-cache-dedupe', ...acdMeta },
      { name: 'bentocache', ...bentoMeta },
    ],
    memoryHotReads: memoryResults,
    redisL2HotReads: redisResults,
    tieredL1L2HotReads: tieredResults,
    coldHerd200: herdResults,
    evictionZipfScan: evictionResults,
  };

  writeFileSync(resolve(RESULTS_DIR, '03-head-to-head.json'), JSON.stringify(report, null, 2));

  console.log(`Benchmark #3 — Fair Head-to-Head (Node ${process.version}, ${redisInstance.label})\n`);
  console.log('Package Footprint:');
  console.log(`- flight-shield v${fsMeta.version}: ${fsMeta.runtimeDeps} runtime deps (dist/index.js: ${(distBytes / 1024).toFixed(1)} KB, dist/http.js: ${(distHttpBytes / 1024).toFixed(1)} KB)`);
  console.log(`- async-cache-dedupe v${acdMeta.version}: ${acdMeta.runtimeDeps} runtime deps`);
  console.log(`- bentocache v${bentoMeta.version}: ${bentoMeta.runtimeDeps} runtime deps\n`);

  console.log(`=== Memory Hot Reads (${MEM_OPS} ops) ===`);
  console.log('| Library | ops/s | p50 | p99 | Wall |');
  console.log('| --- | ---: | ---: | ---: | ---: |');
  for (const r of memoryResults) {
    console.log(`| ${r.library} | ${r.opsPerSec.toLocaleString()} | ${r.p50Ms} ms | ${r.p99Ms} ms | ${r.wallMs} ms |`);
  }

  console.log(`\n=== Tiered L1 + Redis L2 Hot Reads (${MEM_OPS} ops) ===`);
  console.log('| Library | ops/s | p50 | p99 | Wall |');
  console.log('| --- | ---: | ---: | ---: | ---: |');
  for (const r of tieredResults) {
    console.log(`| ${r.library} | ${r.opsPerSec.toLocaleString()} | ${r.p50Ms} ms | ${r.p99Ms} ms | ${r.wallMs} ms |`);
  }

  console.log(`\n=== Single-Tier Redis L2 Hot Reads (${REDIS_OPS} ops, real TCP) ===`);
  console.log('| Library | ops/s | p50 | p99 | Wall |');
  console.log('| --- | ---: | ---: | ---: | ---: |');
  for (const r of redisResults) {
    console.log(`| ${r.library} | ${r.opsPerSec.toLocaleString()} | ${r.p50Ms} ms | ${r.p99Ms} ms | ${r.wallMs} ms |`);
  }

  console.log(`\n=== Cold-Miss Herd (${HERD_CALLERS} concurrent callers, ${HERD_LATENCY_MS} ms loader, real Redis L2) ===`);
  console.log('| Library | DB calls | p50 | p99 | Wall |');
  console.log('| --- | ---: | ---: | ---: | ---: |');
  for (const r of herdResults) {
    console.log(`| ${r.library} | ${r.dbCalls} | ${r.p50Ms} ms | ${r.p99Ms} ms | ${r.wallMs} ms |`);
  }

  console.log(`\n=== Eviction Hit Ratio (Zipf s=1.0 + 25% one-hit-wonder scan, cap=${cap}, ${traceLen} ops) ===`);
  console.log('| Policy | Hits | Hit Ratio | Wall |');
  console.log('| --- | ---: | ---: | ---: |');
  for (const r of evictionResults) {
    console.log(`| ${r.policy} | ${r.hits.toLocaleString()} | ${r.hitRatioPct}% | ${r.wallMs} ms |`);
  }
} finally {
  redisA.disconnect();
  redisB.disconnect();
  redisC.disconnect();
  await redisInstance.stop();
}
