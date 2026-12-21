import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRedisAdapter,
  MemoryCacheAdapter,
  StampedeShield,
} from '../../src/index.js';
import { withExpressShield } from '../../src/http.js';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Unexpected server address');
  }
  return `http://127.0.0.1:${address.port}`;
}

describe('integration: flight-shield/http over real loopback HTTP', () => {
  it('coalesces 25 concurrent HTTP GETs, sets X-Cache headers, soft-purges via PATCH, and survives Redis outage', async () => {
    const store = new Map<string, string>();
    let down = false;
    const shield = new StampedeShield<{ version: number }>(
      createRedisAdapter(
        {
          async get(k: string) {
            if (down) throw new Error('ECONNRESET');
            return store.get(k) ?? null;
          },
          async set(k: string, v: string) {
            if (down) throw new Error('ECONNRESET');
            store.set(k, v);
            return 'OK';
          },
          async del(k: string) {
            return store.delete(k) ? 1 : 0;
          },
        },
        { prefix: 'srv:' },
      ),
    );

    let dbCalls = 0;
    let version = 1;
    const handler = withExpressShield(
      shield,
      async () => {
        dbCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return { version };
      },
      {
        ttlMs: 30_000,
        staleTtlMs: 60_000,
        beta: 0,
        debugHeaders: true,
        onCacheError: () => {},
      },
    );

    const server = createServer((req, res) => {
      if (req.method === 'PATCH') {
        version += 1;
        shield.softPurge(`GET:${req.url}`).then(() => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ updated: true }));
        });
        return;
      }
      handler(req, res, (err) => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });

    const baseUrl = await listen(server);

    // 25 concurrent GETs -> 1 DB call
    const burst = await Promise.all(
      Array.from({ length: 25 }, () => fetch(`${baseUrl}/item?b=2&a=1`)),
    );
    expect(dbCalls).toBe(1);
    expect(burst.every((r) => r.status === 200 && r.headers.get('x-cache') === 'MISS')).toBe(true);
    expect(burst.every((r) => r.headers.get('x-flight-coalesced') === '25')).toBe(true);

    // Subsequent GET is a fresh hit
    const fresh = await fetch(`${baseUrl}/item?a=1&b=2`);
    expect(fresh.headers.get('x-cache')).toBe('FRESH');
    expect(await fresh.json()).toEqual({ version: 1 });
    expect(dbCalls).toBe(1);

    // PATCH softPurge -> next GET serves STALE immediately and revalidates
    await fetch(`${baseUrl}/item?a=1&b=2`, { method: 'PATCH' });
    const stale = await fetch(`${baseUrl}/item?a=1&b=2`);
    expect(stale.headers.get('x-cache')).toBe('STALE');
    expect(stale.headers.get('x-cache-revalidated')).toBe('true');
    expect(await stale.json()).toEqual({ version: 1 });

    // Redis outage -> fails open with 200 OK and X-Cache-Error: true
    down = true;
    const outage = await fetch(`${baseUrl}/other`);
    expect(outage.status).toBe(200);
    expect(outage.headers.get('x-cache')).toBe('MISS');
    expect(outage.headers.get('x-cache-error')).toBe('true');
  });

  it('aborts only the disconnected client without aborting sibling HTTP callers', async () => {
    const shield = new StampedeShield<{ ok: string }>(new MemoryCacheAdapter());
    let release!: (val: { ok: string }) => void;
    let loaderAborted = false;
    const gate = new Promise<{ ok: string }>((r) => { release = r; });

    const handler = withExpressShield(
      shield,
      (_req, signal) => {
        signal.addEventListener('abort', () => { loaderAborted = true; });
        return gate;
      },
      { ttlMs: 5_000, key: 'disconnect-test' },
    );

    const server = createServer((req, res) => {
      handler(req, res, (err) => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });

    const baseUrl = await listen(server);
    const ac = new AbortController();
    const doomed = fetch(`${baseUrl}/slow`, { signal: ac.signal }).catch((e) => e);
    const survivor = fetch(`${baseUrl}/slow`);

    await new Promise((r) => setTimeout(r, 25));
    ac.abort();
    await doomed;
    await new Promise((r) => setTimeout(r, 25));
    expect(loaderAborted).toBe(false);

    release({ ok: 'survived' });
    const res = await survivor;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: 'survived' });
  });
});
