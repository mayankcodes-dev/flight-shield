import { createServer } from 'node:http';
import { createRedisAdapter, StampedeShield } from 'flight-shield';
import { withExpressShield } from 'flight-shield/http';

// Stateful in-memory mock mimicking a node-redis v4/v5 client (`get`, `set` with `PX`, `del`).
const redisStore = new Map();
let simulateOutage = false;

const redisClient = {
  async get(key) {
    if (simulateOutage) throw new Error('ECONNRESET: Redis unreachable');
    return redisStore.get(key) ?? null;
  },
  async set(key, value, _opts) {
    if (simulateOutage) throw new Error('READONLY: Redis read-only');
    redisStore.set(key, value);
    return 'OK';
  },
  async del(key) {
    return redisStore.delete(key) ? 1 : 0;
  },
};

const shield = new StampedeShield(
  createRedisAdapter(redisClient, { prefix: 'api:' }),
);

let dbVersion = 1;
const db = {
  async getProduct(id, _signal) {
    await new Promise((r) => setTimeout(r, 15));
    return { id, name: 'Pro Plan', version: dbVersion };
  },
  async updateProduct(id) {
    dbVersion += 1;
    await shield.softPurge(`GET:/products/${id}`);
    return { id, updated: true, version: dbVersion };
  },
};

const productHandler = withExpressShield(
  shield,
  (req, signal) => db.getProduct((req.url ?? '/products/1').split('/').pop(), signal),
  {
    ttlMs: 30_000,
    staleTtlMs: 120_000,
    beta: 0,
    debugHeaders: true,
    onCacheError: (err, op, key) =>
      console.warn(`[fail-open] Redis ${op} failed for ${key}: ${err.message}`),
  },
);

const server = createServer((req, res) => {
  const url = req.url ?? '/';
  if (req.method === 'PATCH' && url.startsWith('/products/')) {
    const id = url.split('/').pop();
    db.updateProduct(id).then((body) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body));
    });
    return;
  }
  productHandler(req, res, (err) => {
    console.error(err);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Internal Server Error' }));
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

try {
  // 1. Cold miss
  const r1 = await fetch(`${baseUrl}/products/42`);
  console.log('1. MISS:', r1.headers.get('x-cache'), await r1.json());

  // 2. Fresh hit
  const r2 = await fetch(`${baseUrl}/products/42`);
  console.log('2. FRESH:', r2.headers.get('x-cache'), await r2.json());

  // 3. Mutation triggers softPurge -> next read serves stale instantly and refreshes
  await fetch(`${baseUrl}/products/42`, { method: 'PATCH' });
  const r3 = await fetch(`${baseUrl}/products/42`);
  console.log('3. STALE after softPurge:', r3.headers.get('x-cache'), 'revalidated=', r3.headers.get('x-cache-revalidated'), await r3.json());

  // 4. Redis outage -> fail-open fallback keeps route serving 200 OK
  simulateOutage = true;
  const r4 = await fetch(`${baseUrl}/products/99`);
  console.log('4. FAIL-OPEN during Redis outage:', r4.status, r4.headers.get('x-cache'), 'cache-error=', r4.headers.get('x-cache-error'), await r4.json());
} finally {
  server.close();
}
