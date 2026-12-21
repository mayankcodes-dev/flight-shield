// runtime-smoke.mjs — pure Web-API smoke suite runnable on Node 20+, Bun, and Deno.
// Zero `node:*` imports so Edge/Deno/Bun verification stays completely self-contained.
import {
  BatchFlight,
  createRedisAdapter,
  MemoryCacheAdapter,
  serializeKey,
  SingleFlight,
  StampedeShield,
  TieredCacheAdapter,
} from '../dist/index.js';
import {
  defaultHttpKey,
  withHonoShield,
  withWebShield,
} from '../dist/http.js';

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Smoke assertion failed: ${message}`);
  }
}

async function runCoreChecks(label) {
  // 1. SingleFlight
  const sf = new SingleFlight();
  let sfExecs = 0;
  const sfValues = await Promise.all(
    Array.from({ length: 25 }, () =>
      sf.do(
        'hot',
        async () => {
          sfExecs += 1;
          await new Promise((r) => setTimeout(r, 10));
          return { ok: true };
        },
        { timeoutMs: 2_000, maxFlightWindowMs: 1_000, clone: true },
      ),
    ),
  );
  assert(sfExecs === 1, `${label}: expected 1 flight execution, got ${sfExecs}`);
  assert(sfValues.length === 25 && sfValues[0] !== sfValues[1], `${label}: clone isolation`);
  const sfStats = sf.getStats();
  assert(sfStats.totalCalls === 25 && sfStats.coalescedCalls === 24, `${label}: SingleFlight stats`);

  // 2. MemoryCacheAdapter (maxBytes) + TieredCacheAdapter + createRedisAdapter + StampedeShield
  const store = new Map();
  const l2 = createRedisAdapter(
    {
      async get(k) { return store.get(k) ?? null; },
      async set(k, v) { store.set(k, v); return 'OK'; },
      async del(k) { return store.delete(k) ? 1 : 0; },
    },
    { prefix: 'smoke:' },
  );
  const l1 = new MemoryCacheAdapter({ maxEntries: 100, maxBytes: 4_096 });
  const shield = new StampedeShield(new TieredCacheAdapter({ l1, l2, l1TtlCapMs: 5_000 }));

  let dbVersion = 1;
  const load = async () => {
    await new Promise((r) => setTimeout(r, 5));
    return { version: dbVersion };
  };

  const miss = await shield.getOrSetWithMeta('k', load, { ttlMs: 5_000, staleTtlMs: 10_000, beta: 0 });
  assert(miss.status === 'miss' && miss.value.version === 1, `${label}: shield miss`);
  const hit = await shield.getOrSetWithMeta('k', load, { ttlMs: 5_000, staleTtlMs: 10_000, beta: 0 });
  assert(hit.status === 'fresh' && hit.value.version === 1, `${label}: shield hit`);

  dbVersion = 2;
  await shield.softPurge('k');
  const softFresh = await shield.getOrSetWithMeta('k', load, {
    ttlMs: 5_000,
    staleTtlMs: 10_000,
    softTimeoutMs: 200,
  });
  assert(softFresh.status === 'fresh' && softFresh.value.version === 2, `${label}: softTimeoutMs`);
  assert(l1.byteSize > 0, `${label}: byteSize tracked`);
  assert(shield.getStats().hitRatio > 0.5, `${label}: shield stats`);

  // 3. BatchFlight
  const batch = new BatchFlight(
    async (ids) => new Map(ids.map((id) => [id, `u:${id}`])),
    { maxBatchSize: 2, maxConcurrentBatches: 1, maxWindowMs: 5 },
  );
  const users = await batch.loadMany([1, 2, 2, 3]);
  assert(users.join(',') === 'u:1,u:2,u:2,u:3', `${label}: BatchFlight loadMany`);

  // 4. serializeKey
  const circular = { n: 10n, set: new Set([1, '1']) };
  circular.self = circular;
  const keyA = serializeKey({ b: 2, a: circular });
  const keyB = serializeKey({ a: circular, b: 2 });
  assert(keyA === keyB, `${label}: serializeKey canonical`);

  // 5. flight-shield/http Web Standard + Hono
  const webShield = new StampedeShield(new MemoryCacheAdapter());
  const waitUntil = [];
  const ctx = { waitUntil: (p) => waitUntil.push(p) };
  const webHandler = withWebShield(
    webShield,
    async () => Response.json({ runtime: label }, { headers: { 'set-cookie': 'drop=me' } }),
    { ttlMs: 5_000, staleTtlMs: 10_000, beta: 0 },
  );
  const req1 = new Request('https://smoke.dev/info?b=2&a=1');
  const req2 = new Request('https://smoke.dev/info?a=1&b=2');
  assert(defaultHttpKey(req1) === defaultHttpKey(req2), `${label}: defaultHttpKey`);
  const res1 = await webHandler(req1, {}, ctx);
  const res2 = await webHandler(req2, {}, ctx);
  assert(res1.headers.get('x-cache') === 'MISS', `${label}: web MISS`);
  assert(res2.headers.get('x-cache') === 'FRESH', `${label}: web FRESH`);
  assert(res1.headers.get('set-cookie') === null, `${label}: strip set-cookie`);
  assert((await res2.json()).runtime === label, `${label}: web body`);

  // Binary round-trip > 8KB
  const bytes = new Uint8Array(9_000);
  bytes.fill(42);
  const binHandler = withWebShield(webShield, async () => new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }), { key: 'bin', beta: 0 });
  await binHandler(new Request('https://smoke.dev/bin'));
  const binCached = await binHandler(new Request('https://smoke.dev/bin'));
  assert(new Uint8Array(await binCached.arrayBuffer()).length === 9_000, `${label}: binary snapshot`);

  // Hono middleware
  const honoMw = withHonoShield(webShield, { key: 'hono:1', beta: 0 });
  const honoCtx = { req: { raw: new Request('https://smoke.dev/hono') }, res: new Response() };
  await honoMw(honoCtx, async () => { honoCtx.res = Response.json({ hono: true }); });
  assert(honoCtx.res.headers.get('x-cache') === 'MISS', `${label}: hono MISS`);
  assert((await honoCtx.res.json()).hono === true, `${label}: hono body`);
}

// Run under native runtime
const runtimeName =
  typeof globalThis.Deno !== 'undefined'
    ? `Deno ${globalThis.Deno.version.deno}`
    : typeof globalThis.Bun !== 'undefined'
      ? `Bun ${globalThis.Bun.version}`
      : `Node ${globalThis.process?.versions?.node ?? 'unknown'}`;

await runCoreChecks(runtimeName);

// Run under simulated WinterTC / Cloudflare Workers numeric timers (no .unref())
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
const timerMap = new Map();
let nextTimerId = 1;
globalThis.setTimeout = (fn, ms, ...args) => {
  const id = nextTimerId++;
  const realHandle = originalSetTimeout(() => {
    timerMap.delete(id);
    fn(...args);
  }, ms);
  timerMap.set(id, realHandle);
  return id; // Plain number — matches Cloudflare Workers / browsers (no .unref())
};
globalThis.clearTimeout = (id) => {
  const realHandle = timerMap.get(id);
  if (realHandle !== undefined) {
    timerMap.delete(id);
    originalClearTimeout(realHandle);
  }
};
try {
  await runCoreChecks(`${runtimeName} (numeric-timer edge mode)`);
} finally {
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
}

console.log(`Runtime smoke suite passed on ${runtimeName} (+ numeric-timer edge mode).`);
