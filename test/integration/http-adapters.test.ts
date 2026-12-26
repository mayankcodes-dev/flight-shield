import { createServer, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRedisAdapter,
  MemoryCacheAdapter,
  StampedeShield,
} from '../../src/index.js';
import {
  createHttpShield,
  withExpressShield,
  withFastifyShield,
  withWebShield,
  type CachedResponseSnapshot,
  type FastifyReplyLike,
} from '../../src/http.js';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => {
        server.close(() => resolve());
        // An aborted fetch can leave a replacement socket idle in the pool.
        server.closeAllConnections();
      }),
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

function fastifyReply(res: ServerResponse): FastifyReplyLike {
  return {
    raw: res,
    header(name, value) { res.setHeader(name, value); },
  };
}

function sendUnexpectedError(res: ServerResponse): void {
  if (!res.writableEnded) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Internal Server Error' }));
  }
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

    const burstSize = 25;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let dbCalls = 0;
    let version = 1;
    const handler = withExpressShield(
      shield,
      async () => {
        dbCalls += 1;
        await gate;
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
      handler(req, res, () => sendUnexpectedError(res));
    });

    const baseUrl = await listen(server);

    // Hold the loader until even the last socket has reached the foreground flight.
    const pending = Promise.all(
      Array.from({ length: burstSize }, () => fetch(`${baseUrl}/item?b=2&a=1`)),
    );
    try {
      await expect.poll(() => shield.getStats().misses, { timeout: 5_000 }).toBe(burstSize);
    } finally {
      release();
    }
    const burst = await pending;
    expect(dbCalls).toBe(1);
    expect(burst.every((r) => r.status === 200 && r.headers.get('x-cache') === 'MISS')).toBe(true);
    expect(burst.every((r) => r.headers.get('x-flight-coalesced') === String(burstSize))).toBe(true);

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

    let disconnected = false;
    const server = createServer((req, res) => {
      res.once('close', () => {
        if (!res.writableEnded) disconnected = true;
      });
      handler(req, res, () => sendUnexpectedError(res));
    });

    const baseUrl = await listen(server);
    const ac = new AbortController();
    const doomed = fetch(`${baseUrl}/slow`, { signal: ac.signal });
    const survivor = fetch(`${baseUrl}/slow`);

    try {
      await expect.poll(() => shield.getStats().misses, { timeout: 5_000 }).toBe(2);
      ac.abort();
      await expect(doomed).rejects.toMatchObject({ name: 'AbortError' });
      await expect.poll(() => disconnected, { timeout: 5_000 }).toBe(true);
      expect(loaderAborted).toBe(false);
    } finally {
      release({ ok: 'survived' });
    }
    const res = await survivor;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: 'survived' });
  });

  it.each(['web', 'hono', 'express', 'fastify'] as const)(
    'applies shared method and header defaults over HTTP with the %s adapter',
    async (adapter) => {
      const options = {
        methods: ['PUT'],
        headerName: 'X-Route-Cache',
        debugHeaders: true,
        ttlMs: 30_000,
        beta: 0,
      };
      const http = createHttpShield(new StampedeShield<unknown>(), options);
      const snapshotHttp = createHttpShield(
        new StampedeShield<CachedResponseSnapshot>(),
        options,
      );
      let calls = 0;
      const load = () => ({ adapter, call: ++calls });
      const express = http.express(load);
      const fastify = http.fastify(load);
      const web = snapshotHttp.web(() => Response.json(load(), { status: 201 }));
      const hono = snapshotHttp.hono();

      // Use actual sockets, with just the reply/context surface each framework provides.
      const server = createServer((req, res) => {
        async function dispatch(): Promise<void> {
          if (adapter === 'express') {
            await express(req, res, (error) => { throw error; });
            return;
          }
          if (adapter === 'fastify') {
            const value = await fastify(req, fastifyReply(res));
            res.end(JSON.stringify(value));
            return;
          }

          const request = new Request(new URL(req.url ?? '/', baseUrl), { method: req.method ?? 'GET' });
          let response: Response;
          if (adapter === 'web') {
            response = await web(request);
          } else {
            const context = { req: { raw: request }, res: new Response() };
            await hono(context, async () => { context.res = Response.json(load(), { status: 201 }); });
            response = context.res;
          }
          res.statusCode = response.status;
          response.headers.forEach((value, name) => res.setHeader(name, value));
          res.end(await response.text());
        }
        dispatch().catch((error) => res.destroy(error));
      });
      const baseUrl = await listen(server);
      const status = adapter === 'web' || adapter === 'hono' ? 201 : 200;

      const miss = await fetch(`${baseUrl}/item?b=2&a=1`, { method: 'PUT' });
      expect(miss.status).toBe(status);
      expect(miss.headers.get('x-route-cache')).toBe('MISS');
      expect(miss.headers.get('x-flight-coalesced')).toBe('1');
      expect(miss.headers.get('x-cache')).toBeNull();
      expect(await miss.json()).toEqual({ adapter, call: 1 });

      const fresh = await fetch(`${baseUrl}/item?a=1&b=2`, { method: 'PUT' });
      expect(fresh.status).toBe(status);
      expect(fresh.headers.get('x-route-cache')).toBe('FRESH');
      expect(fresh.headers.get('x-flight-coalesced')).toBe('0');
      expect(await fresh.json()).toEqual({ adapter, call: 1 });

      // A factory methods override must also turn off caching for the default GET.
      const bypass = await fetch(`${baseUrl}/item?a=1&b=2`);
      expect(bypass.headers.get('x-route-cache')).toBeNull();
      expect(bypass.headers.get('x-flight-coalesced')).toBeNull();
      expect(await bypass.json()).toEqual({ adapter, call: 2 });
    },
  );

  it('reports MISS instead of FRESH when a soft-timeout HTTP refresh is uncacheable', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let body = 'old';
    let cacheable = true;
    const handler = withWebShield(
      shield,
      () => new Response(body),
      {
        key: 'uncacheable-refresh', ttlMs: 1_000, staleTtlMs: 60_000,
        softTimeoutMs: 2_000, shouldCacheResponse: () => cacheable,
      },
    );
    expect(await (await handler(new Request('https://example.test/'))).text()).toBe('old');
    await shield.softPurge('uncacheable-refresh');
    shield.resetStats();
    body = 'new';
    cacheable = false;
    const response = await handler(new Request('https://example.test/'));
    expect(await response.text()).toBe('new');
    expect(response.headers.get('x-cache')).toBe('MISS');
    expect(shield.getStats()).toMatchObject({ misses: 1, freshHits: 0 });
  });

  it('does not abort the shared web handler when the first caller disconnects', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let loaderSignal: AbortSignal | undefined;
    let callerAbortObserved = false;

    const handler = withWebShield(
      shield,
      async (request) => {
        loaderSignal = request.signal;
        await gate;
        return Response.json({ ok: true });
      },
      { ttlMs: 5_000, key: 'web-disconnect' },
    );

    const server = createServer((req, res) => {
      const caller = new AbortController();
      req.once('close', () => {
        if (!res.writableEnded) {
          callerAbortObserved = true;
          caller.abort(new Error('client gone'));
        }
      });
      const request = new Request(`http://127.0.0.1${req.url ?? '/'}`, {
        method: req.method ?? 'GET',
        signal: caller.signal,
      });
      handler(request).then(
        async (response) => {
          res.statusCode = response.status;
          response.headers.forEach((value, name) => res.setHeader(name, value));
          res.end(await response.text());
        },
        () => sendUnexpectedError(res),
      );
    });

    const baseUrl = await listen(server);
    const ac = new AbortController();
    const doomed = fetch(`${baseUrl}/slow`, { signal: ac.signal });
    const survivor = fetch(`${baseUrl}/slow`);

    try {
      await expect.poll(() => shield.getStats().misses, { timeout: 5_000 }).toBe(2);
      ac.abort();
      await expect(doomed).rejects.toMatchObject({ name: 'AbortError' });
      await expect.poll(() => callerAbortObserved, { timeout: 5_000 }).toBe(true);
      expect(loaderSignal?.aborted).toBe(false);
    } finally {
      release();
    }
    const res = await survivor;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it.each(['GET', 'POST'])('regression #46: settles the Fastify %s handler without a value when its socket closes before the reply', async (method) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const shield = new StampedeShield<string>();
    const handler = withFastifyShield(shield, async () => {
      await gate;
      return 'late';
    });

    let started = false;
    let closed = false;
    let outcome: unknown;
    const server = createServer((req, res) => {
      started = true;
      res.on('close', () => { closed = true; });
      handler(req, fastifyReply(res)).then(
        (value) => { outcome = { value }; },
        (error: unknown) => { outcome = { error }; },
      );
    });
    const baseUrl = await listen(server);
    const ac = new AbortController();
    const client = fetch(`${baseUrl}/slow`, { method, signal: ac.signal });
    try {
      await expect.poll(() => started, { timeout: 5_000 }).toBe(true);
      ac.abort();
      await expect(client).rejects.toMatchObject({ name: 'AbortError' });
      await expect.poll(() => closed, { timeout: 5_000 }).toBe(true);
      release();
      await expect.poll(() => outcome, { timeout: 5_000 }).toEqual({ value: undefined });
    } finally {
      release();
    }
  });

  it('regression #46: an Express POST handler can end the response itself or lose its client', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const errors: unknown[] = [];
    let settled = 0;
    let slowStarted = false;
    let slowClosed = false;
    const server = createServer((req, res) => {
      if (req.url === '/slow') {
        slowStarted = true;
        res.on('close', () => { slowClosed = true; });
      }
      const handler = withExpressShield(new StampedeShield<string>(), async () => {
        if (req.url === '/direct') {
          res.end('sent by the handler');
        } else {
          await gate;
        }
        return 'ignored';
      });
      handler(req, res, (error) => { errors.push(error); }).then(
        () => { settled += 1; },
        (error: unknown) => { errors.push(error); },
      );
    });
    const baseUrl = await listen(server);

    const direct = await fetch(`${baseUrl}/direct`, { method: 'POST' });
    expect(await direct.text()).toBe('sent by the handler');
    await expect.poll(() => settled, { timeout: 5_000 }).toBe(1);

    const ac = new AbortController();
    const client = fetch(`${baseUrl}/slow`, { method: 'POST', signal: ac.signal });
    try {
      await expect.poll(() => slowStarted, { timeout: 5_000 }).toBe(true);
      ac.abort();
      await expect(client).rejects.toMatchObject({ name: 'AbortError' });
      await expect.poll(() => slowClosed, { timeout: 5_000 }).toBe(true);
    } finally {
      release();
    }
    await expect.poll(() => settled, { timeout: 5_000 }).toBe(2);
    expect(errors).toEqual([]);
  });
});
