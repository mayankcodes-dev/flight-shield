import { MemoryCacheAdapter, StampedeShield, TieredCacheAdapter } from '../dist/index.js';
import { defaultHttpKey, withHonoShield, withWebShield } from '../dist/http.js';

// Use two in-memory tiers so the example runs without a remote cache.
const shield = new StampedeShield(new TieredCacheAdapter({
  l1: new MemoryCacheAdapter(),
  l2: new MemoryCacheAdapter(),
}));
const options = { ttlMs: 30_000, staleTtlMs: 60_000, beta: 0, debugHeaders: true };

const worker = {
  fetch: withWebShield(shield, async (request, env, ctx) => {
    return Response.json({ path: new URL(request.url).pathname, version: await env.loadVersion() });
  }, options),
};

const middleware = withHonoShield(shield, options);
async function honoFetch(request, env, executionCtx) {
  const c = { req: { raw: request }, res: new Response(), executionCtx };
  await middleware(c, async () => {
    c.res = Response.json({ version: await env.loadVersion() });
  });
  return c.res;
}

for (const [name, fetch] of [['worker', worker.fetch], ['hono', honoFetch]]) {
  const request = new Request(`https://edge.example/${name}`);
  const env = { loadVersion: async () => 1 };
  const pending = [];
  // The edge runtime normally keeps these tasks alive after the response.
  const ctx = { waitUntil(task) { pending.push(task); } };

  async function read(expectedStatus, expectedVersion) {
    const response = await fetch(request, env, ctx);
    const status = response.headers.get('X-Cache');
    const revalidated = response.headers.get('X-Cache-Revalidated');
    const { version } = await response.json();
    console.log(name, status, { version, revalidated });
    if (status !== expectedStatus || version !== expectedVersion) {
      throw new Error(`${name}: expected ${expectedStatus} with version ${expectedVersion}`);
    }
  }

  await read('MISS', 1);
  await read('FRESH', 1);
  // Hold the origin response until the stale response has been consumed.
  let finishRefresh;
  const refreshedVersion = new Promise(resolve => { finishRefresh = resolve; });
  env.loadVersion = () => refreshedVersion;
  await shield.softPurge(defaultHttpKey(request));
  await read('STALE', 1);
  if (!pending.length) throw new Error(`${name}: expected a waitUntil refresh`);
  finishRefresh(2);
  await Promise.all(pending);
  await read('FRESH', 2);
}
