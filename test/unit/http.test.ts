import { describe, expect, it, vi } from 'vitest';
import {
  createRedisAdapter,
  MemoryCacheAdapter,
  StampedeShield,
  type CacheAdapter,
} from '../../src/index.js';
import {
  createHttpShield,
  defaultHttpKey,
  withExpressShield,
  withFastifyShield,
  withHonoShield,
  withWebShield,
  type CachedResponseSnapshot,
  type ExpressResponseLike,
  type FastifyReplyLike,
  type HonoContextLike,
} from '../../src/http.js';

describe('flight-shield/http unit tests', () => {
  it('canonicalizes query parameters and method in defaultHttpKey()', () => {
    const a = new Request('https://api.example.com/items?b=2&a=1&a=0');
    const b = new Request('https://api.example.com/items?a=0&b=2&a=1');
    const head = new Request('https://api.example.com/items?a=0&a=1&b=2', { method: 'HEAD' });
    const other = new Request('https://api.example.com/items?a=0&a=1&b=3');

    expect(defaultHttpKey(a)).toBe('GET:https://api.example.com/items?a=0&a=1&b=2');
    expect(defaultHttpKey(a)).toBe(defaultHttpKey(b));
    expect(defaultHttpKey(head)).not.toBe(defaultHttpKey(a));
    expect(defaultHttpKey(other)).not.toBe(defaultHttpKey(a));
  });

  it('sorts mixed-case query keys and values by code unit, not locale', () => {
    // en-US collation puts "a" before "B"; a cache key must not vary with the
    // host locale. Code-unit order puts "B" (0x42) before "a" (0x61).
    const keys = new Request('https://api.example.com/items?a=1&B=2');
    const values = new Request('https://api.example.com/items?tag=a&tag=B');
    const permuted = new Request('https://api.example.com/items?B=2&a=1');

    expect(defaultHttpKey(keys)).toBe('GET:https://api.example.com/items?B=2&a=1');
    expect(defaultHttpKey(values)).toBe('GET:https://api.example.com/items?tag=B&tag=a');
    expect(defaultHttpKey(keys)).toBe(defaultHttpKey(permuted));
  });

  it('offers web() and hono() only for shields that store response snapshots', () => {
    const domainHttp = createHttpShield(
      new StampedeShield<{ id: number; name: string }>(new MemoryCacheAdapter()),
      { ttlMs: 5_000 },
    );
    expect(domainHttp.express).toBeTypeOf('function');
    expect(domainHttp.fastify).toBeTypeOf('function');

    const assertWebIsUnavailable = () => {
      // @ts-expect-error a domain payload cannot be served as an HTTP snapshot
      domainHttp.web(async () => new Response());
      // @ts-expect-error a domain payload cannot be served as an HTTP snapshot
      domainHttp.hono();
    };
    expect(assertWebIsUnavailable).toBeTypeOf('function');

    const snapshotHttp = createHttpShield(
      new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter()),
      { ttlMs: 5_000 },
    );
    expect(snapshotHttp.web).toBeTypeOf('function');
    expect(snapshotHttp.hono).toBeTypeOf('function');
  });

  it('withWebShield caches JSON snapshots, coalesces concurrent callers, clones fresh Responses, strips set-cookie, and detects waitUntil', async () => {
    const redisStore = new Map<string, string>();
    const redis = {
      async get(k: string) { return redisStore.get(k) ?? null; },
      async set(k: string, v: string) { redisStore.set(k, v); return 'OK'; },
      async del(k: string) { return redisStore.delete(k) ? 1 : 0; },
    };
    const shield = new StampedeShield<CachedResponseSnapshot>(
      createRedisAdapter(redis, { prefix: 'http:' }),
    );

    let hits = 0;
    const waitUntilCalls: Array<Promise<unknown>> = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        waitUntilCalls.push(promise);
      },
    };

    const handler = withWebShield(
      shield,
      async (_req: Request, _env: { name: string }, _ctx: typeof ctx) => {
        hits += 1;
        await new Promise((r) => setTimeout(r, 15));
        return Response.json(
          { count: hits },
          {
            headers: {
              'set-cookie': 'sid=secret',
              'cache-control': 'public, max-age=30',
              'x-custom': 'ok',
            },
          },
        );
      },
      { ttlMs: 5_000, staleTtlMs: 10_000, beta: 0, debugHeaders: true },
    );

    // Concurrent cold misses share 1 execution and every caller can read its own body!
    const [r1, r2] = await Promise.all([
      handler(new Request('https://edge.dev/stats?z=1&a=2'), { name: 'prod' }, ctx),
      handler(new Request('https://edge.dev/stats?a=2&z=1'), { name: 'prod' }, ctx),
    ]);
    expect(hits).toBe(1);
    expect(r1.headers.get('x-cache')).toBe('MISS');
    expect(r1.headers.get('x-flight-shared')).toBe('true');
    expect(r1.headers.get('x-flight-coalesced')).toBe('2');
    expect(r1.headers.get('set-cookie')).toBeNull();
    expect(r1.headers.get('x-custom')).toBe('ok');
    expect(await r1.json()).toEqual({ count: 1 });
    expect(await r2.json()).toEqual({ count: 1 });

    // Fresh cache hit
    const r3 = await handler(new Request('https://edge.dev/stats?a=2&z=1'), { name: 'prod' }, ctx);
    expect(r3.headers.get('x-cache')).toBe('FRESH');
    expect(hits).toBe(1);

    // softPurge triggers stale serve + auto-wired waitUntil from ExecutionContext
    await shield.softPurge('GET:https://edge.dev/stats?a=2&z=1');
    const r4 = await handler(new Request('https://edge.dev/stats?a=2&z=1'), { name: 'prod' }, ctx);
    expect(r4.headers.get('x-cache')).toBe('STALE');
    expect(r4.headers.get('x-cache-revalidated')).toBe('true');
    expect(await r4.json()).toEqual({ count: 1 });
    expect(waitUntilCalls).toHaveLength(1);
    await Promise.all(waitUntilCalls);

    const r5 = await handler(new Request('https://edge.dev/stats?a=2&z=1'), { name: 'prod' }, ctx);
    expect(r5.headers.get('x-cache')).toBe('FRESH');
    expect(await r5.json()).toEqual({ count: 2 });

    // Non-GET requests bypass caching completely
    const postRes = await handler(
      new Request('https://edge.dev/stats', { method: 'POST' }),
      { name: 'prod' },
      ctx,
    );
    expect(postRes.headers.get('x-cache')).toBeNull();
    expect(hits).toBe(3);
  });

  it.each([undefined, '', 'text/plain; charset=iso-8859-1', 'text/plain; Charset = "UTF-16LE"'])(
    'preserves response bytes on cache miss and hit for Content-Type %j',
    async (contentType) => {
      const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
      const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);
      const headers = new Headers();
      if (contentType !== undefined) headers.set('content-type', contentType);
      const handler = withWebShield(shield, async () => new Response(bytes, { headers }), {
        ttlMs: 5_000,
        beta: 0,
      });

      for (const status of ['MISS', 'FRESH']) {
        const response = await handler(new Request('https://example.com/blob'));
        expect(response.headers.get('x-cache')).toBe(status);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      }
    },
  );

  it('handles binary payloads (>8KB), HEAD/204 null-body statuses, non-cacheable responses, private/no-store headers, and custom keys', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());

    // 1. Binary round-trip larger than 8,192 chunk size
    const binaryPayload = new Uint8Array(12_345);
    for (let i = 0; i < binaryPayload.length; i += 1) {
      binaryPayload[i] = i % 256;
    }
    const binHandler = withWebShield(
      shield,
      async () =>
        new Response(binaryPayload, {
          headers: {
            'content-type': 'application/octet-stream',
            'content-encoding': 'gzip',
            'content-length': '999',
          },
        }),
      { key: 'bin:asset', ttlMs: 5_000, beta: 0 },
    );

    const b1 = await binHandler(new Request('https://example.com/a'));
    const b2 = await binHandler(new Request('https://example.com/b'));
    expect(b1.headers.get('x-cache')).toBe('MISS');
    expect(b2.headers.get('x-cache')).toBe('FRESH');
    expect(b2.headers.get('content-encoding')).toBeNull();
    expect(new Uint8Array(await b1.arrayBuffer())).toEqual(binaryPayload);
    expect(new Uint8Array(await b2.arrayBuffer())).toEqual(binaryPayload);

    // 2. 204 No Content & HEAD null body
    const nullHandler = withWebShield(
      shield,
      async (req) => new Response(null, { status: req.method === 'HEAD' ? 200 : 204 }),
      { ttlMs: 5_000, beta: 0 },
    );
    expect((await nullHandler(new Request('https://example.com/empty'))).status).toBe(204);
    expect((await nullHandler(new Request('https://example.com/head', { method: 'HEAD' }))).status).toBe(200);

    // 3. 500, private, and no-store responses are NEVER cached
    let errCalls = 0;
    const errHandler = withWebShield(
      shield,
      async (req) => {
        errCalls += 1;
        const p = new URL(req.url).pathname;
        if (p === '/500') return new Response('boom', { status: 500 });
        if (p === '/private') return new Response('secret', { headers: { 'cache-control': 'private, max-age=60' } });
        return new Response('nostore', { headers: { 'cache-control': 'no-store' } });
      },
      { ttlMs: 5_000, beta: 0, key: (req) => new URL(req.url).pathname },
    );

    for (const p of ['/500', '/500', '/private', '/private', '/nostore', '/nostore']) {
      const res = await errHandler(new Request(`https://example.com${p}`));
      expect(res.headers.get('x-cache')).toBe('MISS');
    }
    expect(errCalls).toBe(6);

    // 4. Custom shouldCacheResponse + user shouldCache
    const customCacheCalls = vi.fn(() => false);
    const customHandler = withWebShield(
      shield,
      async () => new Response('ok', { headers: { 'content-type': 'text/plain' } }),
      {
        ttlMs: 5_000,
        shouldCacheResponse: () => true,
        shouldCache: customCacheCalls,
      },
    );
    await customHandler(new Request('https://example.com/custom'));
    expect(customCacheCalls).toHaveBeenCalledTimes(1);
  });

  it('withHonoShield handles safe executionCtx throwing, method bypass, and response replacement', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    const middleware = withHonoShield(shield, { ttlMs: 5_000, beta: 0, headerName: 'X-Edge-Cache' });

    const makeCtx = (url: string, method = 'GET', throwExecCtx = true): HonoContextLike => {
      const ctx: HonoContextLike = {
        req: { raw: new Request(url, { method }) },
        res: new Response('placeholder'),
      };
      if (throwExecCtx) {
        Object.defineProperty(ctx, 'executionCtx', {
          get() {
            throw new Error('No ExecutionContext on Node');
          },
        });
      }
      return ctx;
    };

    let handlerRuns = 0;
    const next = async (ctx: HonoContextLike) => {
      handlerRuns += 1;
      ctx.res = Response.json({ ok: true, run: handlerRuns });
    };

    const c1 = makeCtx('https://hono.dev/items?b=2&a=1');
    await middleware(c1, () => next(c1));
    expect(c1.res.headers.get('x-edge-cache')).toBe('MISS');
    expect(await c1.res.json()).toEqual({ ok: true, run: 1 });

    const c2 = makeCtx('https://hono.dev/items?a=1&b=2');
    await middleware(c2, () => next(c2));
    expect(c2.res.headers.get('x-edge-cache')).toBe('FRESH');
    expect(await c2.res.json()).toEqual({ ok: true, run: 1 });
    expect(handlerRuns).toBe(1);

    const cPost = makeCtx('https://hono.dev/items', 'POST');
    await middleware(cPost, () => next(cPost));
    expect(cPost.res.headers.get('x-edge-cache')).toBeNull();
    expect(handlerRuns).toBe(2);
  });

  it('withExpressShield and withFastifyShield support headers, method bypass, errors, and createHttpShield factory', async () => {
    const shield = new StampedeShield<{ ok: boolean }>(new MemoryCacheAdapter());
    const http = createHttpShield(shield, { ttlMs: 5_000, beta: 0, debugHeaders: true });
    expect(http.shield).toBe(shield);

    // Express with status().json()
    const expressHeaders = new Map<string, string>();
    let expressBody: unknown;
    let expressStatus = 0;
    const expressRes: ExpressResponseLike = {
      writableEnded: false,
      setHeader(k, v) { expressHeaders.set(k.toLowerCase(), v); },
      status(code) { expressStatus = code; return this; },
      json(body) { expressBody = body; this.writableEnded = true; },
    };
    const next = vi.fn();
    const expressHandler = http.express(async () => ({ ok: true }), { statusCode: 201 });
    await expressHandler({ method: 'GET', originalUrl: '/exp?b=2&a=1' }, expressRes, next);
    expect(expressStatus).toBe(201);
    expect(expressBody).toEqual({ ok: true });
    expect(expressHeaders.get('x-cache')).toBe('MISS');
    expect(expressHeaders.get('x-flight-coalesced')).toBe('1');
    expect(next).not.toHaveBeenCalled();

    // Express bypass POST + json()-only fallback
    const postRes: ExpressResponseLike = {
      setHeader() {},
      json(body) { expressBody = body; },
    };
    await expressHandler({ method: 'POST', url: '/exp' }, postRes, next);
    expect(expressBody).toEqual({ ok: true });

    // Express error forwarding via next(err)
    const failing = withExpressShield(shield, async () => {
      throw new Error('db down');
    }, { key: 'fail-exp' });
    await failing({ method: 'GET', url: '/fail' }, expressRes, next);
    expect(next).toHaveBeenCalledWith(expect.any(Error));

    // Fastify wrapper
    const fastifyHeaders = new Map<string, string>();
    const fastifyReply: FastifyReplyLike = {
      header(k, v) { fastifyHeaders.set(k.toLowerCase(), v); },
    };
    const fastifyHandler = http.fastify(async () => ({ ok: true }), { key: 'fst:1' });
    expect(await fastifyHandler({ method: 'GET', url: '/f' }, fastifyReply)).toEqual({ ok: true });
    expect(fastifyHeaders.get('x-cache')).toBe('MISS');
    expect(await fastifyHandler({ method: 'GET', url: '/f' }, fastifyReply)).toEqual({ ok: true });
    expect(fastifyHeaders.get('x-cache')).toBe('FRESH');
    expect(await fastifyHandler({ method: 'POST', url: '/f' }, fastifyReply)).toEqual({ ok: true });
  });

  it('regression #46: writes nothing once the response has ended or the client is gone', async () => {
    const shield = new StampedeShield<string>();
    const next = vi.fn();
    const json = vi.fn();
    const header = vi.fn();
    for (const method of ['GET', 'POST']) {
      for (const closedBy of ['end', 'disconnect']) {
        const caller = new AbortController();
        const raw = { writableEnded: false, on() {}, off() {} };
        const close = async (): Promise<string> => {
          if (closedBy === 'end') {
            raw.writableEnded = true;
          } else {
            caller.abort(new Error('client gone'));
          }
          return 'value';
        };
        const req = { method, url: `/${closedBy}`, signal: caller.signal };
        const expressRes = Object.assign(Object.create(raw) as typeof raw, { setHeader: header, json });
        Object.defineProperty(expressRes, 'writableEnded', { get: () => raw.writableEnded });

        await withExpressShield(shield, close, { key: `express:${closedBy}` })(req, expressRes, next);
        raw.writableEnded = false;
        const reply: FastifyReplyLike = { raw, header };
        await expect(
          withFastifyShield(shield, close, { key: `fastify:${closedBy}` })(req, reply),
        ).resolves.toBeUndefined();
      }
    }
    expect(json).not.toHaveBeenCalled();
    expect(header).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('withFastifyShield still rejects when the handler fails for a connected client', async () => {
    const handler = withFastifyShield(new StampedeShield<string>(), async () => { throw new Error('db down'); });
    for (const method of ['GET', 'POST']) {
      await expect(handler({ method, url: '/fail' }, { header() {} })).rejects.toThrow('db down');
    }
  });

  it('fails open when cache adapter errors and onCacheError is passed', async () => {
    const brokenCache: CacheAdapter<CachedResponseSnapshot> = {
      async get() { throw new Error('redis down'); },
      async set() { throw new Error('redis down'); },
      async delete() {},
    };
    const onCacheError = vi.fn();
    const shield = new StampedeShield<CachedResponseSnapshot>(brokenCache);
    const handler = withWebShield(
      shield,
      async () => Response.json({ alive: true }),
      { onCacheError, debugHeaders: true },
    );

    const res = await handler(new Request('https://example.com/health'));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cache')).toBe('MISS');
    expect(res.headers.get('x-cache-error')).toBe('true');
    expect(await res.json()).toEqual({ alive: true });
    expect(onCacheError).toHaveBeenCalledTimes(2);
  });

  it('covers createHttpShield web/hono helpers, external signal abort, and Express end()/removeListener fallbacks', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    const http = createHttpShield(shield, { ttlMs: 5_000, beta: 0 });

    const web = http.web(async () => Response.json({ via: 'factory-web' }), { key: 'fw' });
    expect(await (await web(new Request('https://example.com/fw'))).json()).toEqual({ via: 'factory-web' });

    const honoMw = http.hono({ key: 'fh' });
    const ctx: HonoContextLike = {
      req: { raw: new Request('https://example.com/fh') },
      res: new Response(),
      executionCtx: { waitUntil() {} },
    };
    await honoMw(ctx, async () => {
      ctx.res = Response.json({ via: 'factory-hono' });
    });
    expect(await ctx.res.json()).toEqual({ via: 'factory-hono' });

    // Express end()-only + removeListener fallback + external AbortSignal
    const jsonShield = new StampedeShield<{ v: number }>(new MemoryCacheAdapter());
    const listeners = new Map<string, Set<() => void>>();
    let rawBody = '';
    const rawRes: ExpressResponseLike = {
      writableEnded: false,
      setHeader() {},
      end(chunk) {
        rawBody = chunk ?? '';
        this.writableEnded = true;
      },
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeListener(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
    };
    const next = vi.fn();
    const ac = new AbortController();
    const expHandler = withExpressShield(jsonShield, async () => ({ v: 1 }), { key: 'end-only' });
    await expHandler({ method: 'GET', url: '/e', signal: ac.signal }, rawRes, next);
    expect(JSON.parse(rawBody)).toEqual({ v: 1 });
    expect(listeners.get('close')?.size ?? 0).toBe(0);

    // Pre-aborted external signal rejects without calling next()
    const preAborted = new AbortController();
    preAborted.abort(new Error('already gone'));
    await expHandler(
      { method: 'GET', url: '/e2', signal: preAborted.signal },
      { writableEnded: false, setHeader() {}, end() {} },
      next,
    );
    expect(next).not.toHaveBeenCalled();

    // External signal aborting mid-flight cancels caller cleanly
    const liveAc = new AbortController();
    const slowHandler = withExpressShield(
      jsonShield,
      () => new Promise<{ v: number }>(() => {}),
      { key: 'slow-exp' },
    );
    const pending = slowHandler(
      { method: 'GET', url: '/slow', signal: liveAc.signal },
      { writableEnded: false, setHeader() {}, end() {} },
      next,
    );
    liveAc.abort(new Error('mid-flight abort'));
    await pending;
    expect(next).not.toHaveBeenCalled();
  });

  it('regression #45: binds web and Hono handlers to the shared loader signal, not caller 1', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let releaseWeb!: () => void;
    const webGate = new Promise<void>((resolve) => { releaseWeb = resolve; });
    let webSignal: AbortSignal | undefined;
    const web = withWebShield(
      shield,
      async (request) => {
        webSignal = request.signal;
        await webGate;
        return Response.json({ via: 'web' });
      },
      { ttlMs: 5_000, beta: 0, key: 'loader-signal-web' },
    );

    const webCaller = new AbortController();
    const webFirst = web(new Request('https://example.com/signal', { signal: webCaller.signal }));
    const webSecond = web(new Request('https://example.com/signal'));
    await expect.poll(() => webSignal).toBeDefined();
    expect(webSignal).not.toBe(webCaller.signal);
    webCaller.abort(new Error('caller 1 gone'));
    await expect(webFirst).rejects.toThrow('caller 1 gone');
    expect(webSignal?.aborted).toBe(false);
    releaseWeb();
    expect(await (await webSecond).json()).toEqual({ via: 'web' });

    // Body-carrying requests keep their own stream: the handler still reads it.
    const post = withWebShield(
      shield,
      async (request) => Response.json({ body: await request.text() }),
      { methods: ['POST'], ttlMs: 5_000, beta: 0, key: 'loader-signal-post' },
    );
    const posted = await post(new Request('https://example.com/post', { method: 'POST', body: 'payload' }));
    expect(await posted.json()).toEqual({ body: 'payload' });

    const honoShield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let releaseHono!: () => void;
    const honoGate = new Promise<void>((resolve) => { releaseHono = resolve; });
    let honoSignal: AbortSignal | undefined;
    const middleware = withHonoShield(honoShield, { ttlMs: 5_000, beta: 0, key: 'loader-signal-hono' });
    const honoNext = async (ctx: HonoContextLike) => {
      honoSignal = ctx.req.raw.signal;
      await honoGate;
      ctx.res = Response.json({ via: 'hono' });
    };
    const honoCaller = new AbortController();
    const request1 = new Request('https://hono.dev/signal', { signal: honoCaller.signal });
    const ctx1: HonoContextLike = { req: { raw: request1 }, res: new Response('placeholder') };
    const ctx2: HonoContextLike = {
      req: { raw: new Request('https://hono.dev/signal') },
      res: new Response('placeholder'),
    };

    const honoFirst = middleware(ctx1, () => honoNext(ctx1));
    const honoSecond = middleware(ctx2, () => honoNext(ctx2));
    await expect.poll(() => honoSignal).toBeDefined();
    expect(honoSignal).not.toBe(honoCaller.signal);
    honoCaller.abort(new Error('caller 1 gone'));
    await expect(honoFirst).rejects.toThrow('caller 1 gone');
    expect(honoSignal?.aborted).toBe(false);
    releaseHono();
    await honoSecond;
    expect(ctx1.req.raw).toBe(request1);
    expect(await ctx2.res.json()).toEqual({ via: 'hono' });
  });

  it('regression #29: skips caching Vary: Authorization/Cookie/* responses, guards Hono unchanged c.res, and handles malformed URLs', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let calls = 0;
    const varyHandler = withWebShield(
      shield,
      async (req) => {
        calls += 1;
        const p = new URL(req.url).pathname;
        const vary = p === '/auth' ? 'Authorization' : p === '/cookie' ? 'Accept-Encoding, Cookie' : '*';
        return Response.json({ calls }, { headers: { vary } });
      },
      { ttlMs: 5_000, beta: 0, key: (req) => new URL(req.url).pathname },
    );

    for (const p of ['/auth', '/auth', '/cookie', '/cookie', '/star', '/star']) {
      const res = await varyHandler(new Request(`https://example.com${p}`));
      expect(res.headers.get('x-cache')).toBe('MISS');
    }
    expect(calls).toBe(6);

    // Hono untouched placeholder c.res must NOT be cached
    const honoShield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    const honoMw = withHonoShield(honoShield, { key: 'hono-untouched', ttlMs: 5_000, beta: 0 });
    const ctx1: HonoContextLike = {
      req: { raw: new Request('https://hono.dev/empty') },
      res: new Response('placeholder', { status: 200 }),
    };
    await honoMw(ctx1, async () => { /* intentionally leaves c.res unchanged */ });
    expect(ctx1.res.headers.get('x-cache')).toBe('MISS');

    const ctx2: HonoContextLike = {
      req: { raw: new Request('https://hono.dev/empty') },
      res: new Response('fresh-placeholder', { status: 200 }),
    };
    await honoMw(ctx2, async () => {
      ctx2.res = Response.json({ fresh: true });
    });
    expect(ctx2.res.headers.get('x-cache')).toBe('MISS');
    expect(await ctx2.res.json()).toEqual({ fresh: true });

    // Malformed URL falls back cleanly in Express wrapper instead of throwing TypeError
    const jsonShield = new StampedeShield<{ ok: boolean }>(new MemoryCacheAdapter());
    const next = vi.fn();
    const exp = withExpressShield(jsonShield, async () => ({ ok: true }));
    let sent = '';
    await exp(
      { method: 'GET', originalUrl: 'http://[invalid' },
      { setHeader() {}, end(chunk) { sent = chunk ?? ''; } },
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(JSON.parse(sent)).toEqual({ ok: true });
  });

  it('regression #90: treats absolute URL schemes case-insensitively in defaultHttpKey()', () => {
    // A real Request normalizes its URL, so use Request-like objects to keep the raw casing.
    const key = (url: string) => defaultHttpKey({ method: 'GET', url } as Request);
    const expected = 'GET:https://example.com/items?a=1&b=2';

    expect(key('https://example.com/items?a=1&b=2')).toBe(expected);
    expect(key('HTTPS://Example.COM/items?b=2&a=1')).toBe(expected);
    expect(key('HtTpS://example.com/items?b=2&a=1')).toBe(expected);
    expect(key('HTTP://Example.COM/items')).toBe('GET:http://example.com/items');

    expect(key('HTTPS://a.example/items')).not.toBe(key('HTTPS://b.example/items'));
    expect(key('HTTPS://a.example/items')).not.toBe(key('/items'));

    expect(key('//example.com/items')).toBe('GET://example.com/items');
  });

  it('regression #58: keeps protocol-relative request targets distinct from root and path cache keys', async () => {
    const expressShield = new StampedeShield<{ path: string }>(new MemoryCacheAdapter());
    const expressKeys: string[] = [];
    const origExpress = expressShield.getOrSetWithMeta.bind(expressShield);
    expressShield.getOrSetWithMeta = (key, ...rest) => {
      expressKeys.push(key);
      return origExpress(key, ...rest);
    };

    const expressHandler = withExpressShield(
      expressShield,
      async (req) => ({ path: req.originalUrl ?? req.url ?? '/' }),
      { ttlMs: 10_000, beta: 0 },
    );
    const runExpress = async (url: string) => {
      const headers: Record<string, string> = {};
      let body = '';
      await expressHandler(
        { method: 'GET', originalUrl: url, url, headers: {} },
        { setHeader(k, v) { headers[k] = v; }, end(chunk) { body = chunk ?? ''; } },
        () => {},
      );
      return { headers, body: JSON.parse(body) as { path: string } };
    };

    const root = await runExpress('/');
    const doubleSlashAdmin = await runExpress('//admin');
    const admin = await runExpress('/admin?a=1&b=2');
    const evilAdmin = await runExpress('//evil.com/admin?b=2&a=1');
    const evilAdminSorted = await runExpress('//evil.com/admin?a=1&b=2');
    const tripleSlash = await runExpress('///admin');
    const slashBackslash = await runExpress('/\\evil.com/admin');

    expect(root.body).toEqual({ path: '/' });
    expect(doubleSlashAdmin.body).toEqual({ path: '//admin' });
    expect(doubleSlashAdmin.headers['X-Cache']).toBe('MISS');
    expect(admin.body).toEqual({ path: '/admin?a=1&b=2' });
    expect(evilAdmin.body).toEqual({ path: '//evil.com/admin?b=2&a=1' });
    expect(evilAdmin.headers['X-Cache']).toBe('MISS');
    expect(evilAdminSorted.headers['X-Cache']).toBe('FRESH');
    expect(tripleSlash.body).toEqual({ path: '///admin' });
    expect(tripleSlash.headers['X-Cache']).toBe('MISS');
    expect(slashBackslash.body).toEqual({ path: '/\\evil.com/admin' });
    expect(slashBackslash.headers['X-Cache']).toBe('MISS');

    expect(expressKeys).toEqual([
      'GET:/',
      'GET://admin',
      'GET:/admin?a=1&b=2',
      'GET://evil.com/admin?a=1&b=2',
      'GET://evil.com/admin?a=1&b=2',
      'GET:///admin',
      'GET:/\\evil.com/admin',
    ]);

    const fastifyShield = new StampedeShield<{ path: string }>(new MemoryCacheAdapter());
    const fastifyKeys: string[] = [];
    const origFastify = fastifyShield.getOrSetWithMeta.bind(fastifyShield);
    fastifyShield.getOrSetWithMeta = (key, ...rest) => {
      fastifyKeys.push(key);
      return origFastify(key, ...rest);
    };

    const fastifyHandler = withFastifyShield(
      fastifyShield,
      async (req) => ({ path: req.url ?? req.raw?.url ?? '/' }),
      { ttlMs: 10_000, beta: 0 },
    );
    const runFastify = async (url: string) => {
      const headers: Record<string, string> = {};
      const body = await fastifyHandler(
        { method: 'GET', url, headers: {} },
        { header(k, v) { headers[k] = v; } },
      );
      return { headers, body };
    };

    const fRoot = await runFastify('/');
    const fDoubleSlash = await runFastify('//admin');
    const fEvil = await runFastify('//evil.com/admin?b=2&a=1');
    expect(fRoot.body).toEqual({ path: '/' });
    expect(fDoubleSlash.body).toEqual({ path: '//admin' });
    expect(fDoubleSlash.headers['X-Cache']).toBe('MISS');
    expect(fEvil.body).toEqual({ path: '//evil.com/admin?b=2&a=1' });
    expect(fEvil.headers['X-Cache']).toBe('MISS');
    expect(fastifyKeys).toEqual([
      'GET:/',
      'GET://admin',
      'GET://evil.com/admin?a=1&b=2',
    ]);
  });

  it('regression #71: skips caching 206 Partial Content and bypasses cache for Range requests', async () => {
    // 1. Web: origin returning 206 (even without a Range request header) must not cache it.
    const partialShield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let partialCalls = 0;
    const partialHandler = withWebShield(
      partialShield,
      async () => {
        partialCalls += 1;
        if (partialCalls === 1) {
          return new Response('abcd', {
            status: 206,
            headers: { 'content-range': 'bytes 0-3/10', 'content-type': 'text/plain' },
          });
        }
        return new Response('abcdefghij', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      },
      { ttlMs: 60_000, beta: 0 },
    );

    const firstPartial = await partialHandler(new Request('https://example.com/partial'));
    expect(firstPartial.status).toBe(206);
    expect(firstPartial.headers.get('X-Cache')).toBe('MISS');
    expect(await firstPartial.text()).toBe('abcd');

    const fullAfterPartial = await partialHandler(new Request('https://example.com/partial'));
    expect(fullAfterPartial.status).toBe(200);
    expect(fullAfterPartial.headers.get('X-Cache')).toBe('MISS');
    expect(await fullAfterPartial.text()).toBe('abcdefghij');

    const cachedFull = await partialHandler(new Request('https://example.com/partial'));
    expect(cachedFull.status).toBe(200);
    expect(cachedFull.headers.get('X-Cache')).toBe('FRESH');
    expect(await cachedFull.text()).toBe('abcdefghij');

    // 2. Web: Range request before and after full GET must never poison or receive cached 200.
    const rangeShield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    const rangeHandler = withWebShield(
      rangeShield,
      async (req) => {
        if (req.headers.get('range') === 'bytes=0-3') {
          return new Response('abcd', {
            status: 206,
            headers: { 'content-range': 'bytes 0-3/10', 'content-type': 'text/plain' },
          });
        }
        return new Response('abcdefghij', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        });
      },
      { ttlMs: 60_000, beta: 0 },
    );

    const sliceFirst = await rangeHandler(
      new Request('https://example.com/file', { headers: { range: 'bytes=0-3' } }),
    );
    expect(sliceFirst.status).toBe(206);
    expect(await sliceFirst.text()).toBe('abcd');

    const fullAfterSlice = await rangeHandler(new Request('https://example.com/file'));
    expect(fullAfterSlice.status).toBe(200);
    expect(fullAfterSlice.headers.get('X-Cache')).toBe('MISS');
    expect(await fullAfterSlice.text()).toBe('abcdefghij');

    const sliceAfterFull = await rangeHandler(
      new Request('https://example.com/file', { headers: { range: 'bytes=0-3' } }),
    );
    expect(sliceAfterFull.status).toBe(206);
    expect(await sliceAfterFull.text()).toBe('abcd');

    // 3. Hono: Range requests bypass caching in both directions.
    const honoShield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    const honoMw = withHonoShield(honoShield, { ttlMs: 60_000, beta: 0 });
    const runHono = async (headers?: Record<string, string>) => {
      const ctx: HonoContextLike = {
        req: { raw: new Request('https://hono.dev/file', headers ? { headers } : undefined) },
        res: new Response('placeholder', { status: 200 }),
      };
      await honoMw(ctx, async () => {
        if (ctx.req.raw.headers.get('range') === 'bytes=0-3') {
          ctx.res = new Response('abcd', {
            status: 206,
            headers: { 'content-range': 'bytes 0-3/10', 'content-type': 'text/plain' },
          });
        } else {
          ctx.res = new Response('abcdefghij', {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
        }
      });
      return ctx.res;
    };

    const hSlice1 = await runHono({ range: 'bytes=0-3' });
    expect(hSlice1.status).toBe(206);
    expect(await hSlice1.text()).toBe('abcd');

    const hFull = await runHono();
    expect(hFull.status).toBe(200);
    expect(hFull.headers.get('X-Cache')).toBe('MISS');
    expect(await hFull.text()).toBe('abcdefghij');

    const hSlice2 = await runHono({ range: 'bytes=0-3' });
    expect(hSlice2.status).toBe(206);
    expect(await hSlice2.text()).toBe('abcd');
  });

  it('regression #89: preserves Content-Length on HEAD responses across MISS, FRESH, and STALE while stripping it for GET', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

      // 1. withWebShield HEAD preserves Content-Length across MISS, FRESH, and STALE
      const webShield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
      let webCalls = 0;
      const webHandler = withWebShield(
        webShield,
        async () => {
          webCalls += 1;
          return new Response(null, {
            status: 200,
            headers: {
              'content-length': '4096',
              'content-type': 'application/octet-stream',
              'content-encoding': 'gzip',
              'transfer-encoding': 'chunked',
            },
          });
        },
        { ttlMs: 1_000, staleTtlMs: 5_000, beta: 0 },
      );

      const webMiss = await webHandler(new Request('https://example.com/file.bin', { method: 'HEAD' }));
      expect(webMiss.headers.get('x-cache')).toBe('MISS');
      expect(webMiss.headers.get('content-length')).toBe('4096');
      expect(webMiss.headers.get('content-encoding')).toBeNull();
      expect(webMiss.headers.get('transfer-encoding')).toBeNull();

      const webFresh = await webHandler(new Request('https://example.com/file.bin', { method: 'HEAD' }));
      expect(webFresh.headers.get('x-cache')).toBe('FRESH');
      expect(webFresh.headers.get('content-length')).toBe('4096');
      expect(webFresh.headers.get('content-encoding')).toBeNull();
      expect(webFresh.headers.get('transfer-encoding')).toBeNull();

      // Advance past ttlMs (1_000ms) into staleTtlMs window (1_500ms) -> STALE
      vi.advanceTimersByTime(1_500);
      const webStale = await webHandler(new Request('https://example.com/file.bin', { method: 'HEAD' }));
      expect(webStale.headers.get('x-cache')).toBe('STALE');
      expect(webStale.headers.get('content-length')).toBe('4096');
      expect(webCalls).toBeGreaterThanOrEqual(1);

      // 2. withHonoShield HEAD preserves Content-Length across MISS, FRESH, and STALE
      const honoShield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
      const honoMw = withHonoShield(honoShield, { ttlMs: 1_000, staleTtlMs: 5_000, beta: 0 });
      const runHonoHead = async () => {
        const ctx: HonoContextLike = {
          req: { raw: new Request('https://hono.dev/file.bin', { method: 'HEAD' }) },
          res: new Response(),
        };
        await honoMw(ctx, async () => {
          ctx.res = new Response(null, {
            status: 200,
            headers: {
              'content-length': '8192',
              'content-type': 'application/octet-stream',
              'content-encoding': 'br',
            },
          });
        });
        return ctx.res;
      };

      const honoMiss = await runHonoHead();
      expect(honoMiss.headers.get('x-cache')).toBe('MISS');
      expect(honoMiss.headers.get('content-length')).toBe('8192');
      expect(honoMiss.headers.get('content-encoding')).toBeNull();

      const honoFresh = await runHonoHead();
      expect(honoFresh.headers.get('x-cache')).toBe('FRESH');
      expect(honoFresh.headers.get('content-length')).toBe('8192');

      vi.advanceTimersByTime(1_500);
      const honoStale = await runHonoHead();
      expect(honoStale.headers.get('x-cache')).toBe('STALE');
      expect(honoStale.headers.get('content-length')).toBe('8192');

      // 3. Non-HEAD (GET) responses still strip content-encoding, content-length, and transfer-encoding
      const getHandler = withWebShield(
        webShield,
        async () =>
          new Response('hello world', {
            status: 200,
            headers: {
              'content-type': 'text/plain',
              'content-length': '999',
              'content-encoding': 'gzip',
              'transfer-encoding': 'chunked',
            },
          }),
        { ttlMs: 5_000, beta: 0 },
      );

      const getMiss = await getHandler(new Request('https://example.com/get-file'));
      expect(getMiss.headers.get('x-cache')).toBe('MISS');
      expect(getMiss.headers.get('content-length')).toBeNull();
      expect(getMiss.headers.get('content-encoding')).toBeNull();
      expect(getMiss.headers.get('transfer-encoding')).toBeNull();

      const getFresh = await getHandler(new Request('https://example.com/get-file'));
      expect(getFresh.headers.get('x-cache')).toBe('FRESH');
      expect(getFresh.headers.get('content-length')).toBeNull();
      expect(getFresh.headers.get('content-encoding')).toBeNull();
      expect(getFresh.headers.get('transfer-encoding')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips caching Cache-Control: no-cache responses in withWebShield', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let originCalls = 0;
    const handler = withWebShield(
      shield,
      async () => {
        originCalls += 1;
        return Response.json(
          { version: originCalls },
          { headers: { 'cache-control': 'no-cache' } },
        );
      },
      { ttlMs: 60_000, staleTtlMs: 60_000, beta: 0 },
    );

    const first = await handler(new Request('https://example.com/no-cache'));
    expect(first.headers.get('x-cache')).toBe('MISS');
    expect(await first.json()).toEqual({ version: 1 });

    const second = await handler(new Request('https://example.com/no-cache'));
    expect(second.headers.get('x-cache')).toBe('MISS');
    expect(await second.json()).toEqual({ version: 2 });
    expect(originCalls).toBe(2);
  });

  it.each([
    'NO-CACHE',
    'no-cache="set-cookie"',
    'no-cache="Set-Cookie, Authorization"',
    'no-cache, max-age=60',
    'public, no-cache',
  ])('skips caching Cache-Control directive variant %j in withWebShield', async (cacheControl) => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let originCalls = 0;
    const handler = withWebShield(
      shield,
      async () => {
        originCalls += 1;
        return Response.json({ call: originCalls }, { headers: { 'cache-control': cacheControl } });
      },
      { ttlMs: 60_000, beta: 0 },
    );

    const first = await handler(new Request('https://example.com/variant'));
    const second = await handler(new Request('https://example.com/variant'));
    expect(first.headers.get('x-cache')).toBe('MISS');
    expect(second.headers.get('x-cache')).toBe('MISS');
    expect(await first.json()).toEqual({ call: 1 });
    expect(await second.json()).toEqual({ call: 2 });
    expect(originCalls).toBe(2);
  });

  it.each([
    'must-revalidate',
    'public, max-age=60, must-revalidate',
    'max-age=60, ext="a, no-cache"',
  ])('continues caching unrelated Cache-Control header %j in withWebShield', async (cacheControl) => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let originCalls = 0;
    const handler = withWebShield(
      shield,
      async () => {
        originCalls += 1;
        return Response.json({ call: originCalls }, { headers: { 'cache-control': cacheControl } });
      },
      { ttlMs: 60_000, beta: 0 },
    );

    const first = await handler(new Request('https://example.com/cacheable'));
    const second = await handler(new Request('https://example.com/cacheable'));
    expect(first.headers.get('x-cache')).toBe('MISS');
    expect(second.headers.get('x-cache')).toBe('FRESH');
    expect(await second.json()).toEqual({ call: 1 });
    expect(originCalls).toBe(1);
  });

  it.each([
    'no-cache',
    'NO-CACHE',
    'no-cache="set-cookie"',
    'no-cache="Set-Cookie, Authorization"',
    'no-cache, max-age=60',
    'public, no-cache',
  ])('skips caching Cache-Control %j responses in withHonoShield', async (cacheControl) => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    const middleware = withHonoShield(shield, { ttlMs: 60_000, beta: 0 });
    let originCalls = 0;

    const run = async () => {
      const ctx: HonoContextLike = {
        req: { raw: new Request('https://hono.dev/no-cache') },
        res: new Response('placeholder'),
      };
      await middleware(ctx, async () => {
        originCalls += 1;
        ctx.res = Response.json(
          { call: originCalls },
          { headers: { 'cache-control': cacheControl } },
        );
      });
      return ctx.res;
    };

    const first = await run();
    const second = await run();
    expect(first.headers.get('x-cache')).toBe('MISS');
    expect(second.headers.get('x-cache')).toBe('MISS');
    expect(await first.json()).toEqual({ call: 1 });
    expect(await second.json()).toEqual({ call: 2 });
    expect(originCalls).toBe(2);
  });

  it('allows custom shouldCacheResponse to cache Cache-Control: no-cache responses', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let originCalls = 0;
    const handler = withWebShield(
      shield,
      async () => {
        originCalls += 1;
        return Response.json(
          { call: originCalls },
          { headers: { 'cache-control': 'no-cache' } },
        );
      },
      {
        ttlMs: 60_000,
        beta: 0,
        shouldCacheResponse: (res) => res.ok,
      },
    );

    const first = await handler(new Request('https://example.com/override'));
    const second = await handler(new Request('https://example.com/override'));
    expect(first.headers.get('x-cache')).toBe('MISS');
    expect(second.headers.get('x-cache')).toBe('FRESH');
    expect(await second.json()).toEqual({ call: 1 });
    expect(originCalls).toBe(1);
  });
});

describe('withWebShield uncacheable responses', () => {
  it('keeps set-cookie on a no-store response returned to the caller', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    const handler = withWebShield(shield, async () =>
      new Response('ok', {
        status: 200,
        headers: { 'set-cookie': 'sid=secret; HttpOnly', 'cache-control': 'no-store' },
      }),
    );

    const res = await handler(new Request('https://example.com/session'));

    expect(res.headers.get('set-cookie')).toBe('sid=secret; HttpOnly');
  });
});

describe('withWebShield no-store passthrough', () => {
  it('delivers a no-store set-cookie only to the caller that produced it', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let originCalls = 0;
    const handler = withWebShield(shield, async () => {
      originCalls += 1;
      await gate;
      return new Response('ok', {
        status: 200,
        headers: { 'set-cookie': 'sid=alice; HttpOnly', 'cache-control': 'no-store' },
      });
    });

    const leader = handler(new Request('https://example.com/session'));
    const waiter = handler(new Request('https://example.com/session'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    const [leaderRes, waiterRes] = await Promise.all([leader, waiter]);

    expect(originCalls).toBe(1);
    expect(leaderRes.headers.get('set-cookie')).toBe('sid=alice; HttpOnly');
    expect(waiterRes.headers.get('set-cookie')).toBeNull();
  });

  it('keeps content-encoding and the exact body bytes on a no-store response', async () => {
    const shield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    const payload = new Uint8Array([0x1f, 0x8b, 0xff, 0x00, 0x6f, 0x6b]);
    const handler = withWebShield(shield, async () =>
      new Response(payload, {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'content-encoding': 'gzip',
          'cache-control': 'no-store',
        },
      }),
    );

    const res = await handler(new Request('https://example.com/encoded'));

    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(payload);
  });

  it('covers Vary: Accept-Encoding caching, key functions, omitted method/url defaults, finish/close cleanup, and post-load writableEnded', async () => {
    const webShield = new StampedeShield<CachedResponseSnapshot>(new MemoryCacheAdapter());
    // Benign Vary header remains cacheable
    let varyCalls = 0;
    const okVary = withWebShield(
      webShield,
      async () => {
        varyCalls += 1;
        return Response.json({ ok: varyCalls }, { headers: { vary: 'Accept-Encoding' } });
      },
      { ttlMs: 5_000, beta: 0, key: 'ok-vary' },
    );
    expect((await okVary(new Request('https://example.com/v'))).headers.get('x-cache')).toBe('MISS');
    expect((await okVary(new Request('https://example.com/v'))).headers.get('x-cache')).toBe('FRESH');
    expect(varyCalls).toBe(1);

    // Hono with key function resolver
    const honoMw = withHonoShield(webShield, {
      ttlMs: 5_000,
      beta: 0,
      key: (req) => `hfn:${new URL(req.url).pathname}`,
    });
    const hCtx: HonoContextLike = {
      req: { raw: new Request('https://hono.dev/fn') },
      res: new Response('placeholder'),
    };
    await honoMw(hCtx, async () => {
      hCtx.res = Response.json({ fn: true });
    });
    expect(hCtx.res.headers.get('x-cache')).toBe('MISS');

    // Express: function key, close when writableEnded=true (no abort), finish event detaches listeners,
    // omitted method/url fallback, and writableEnded flipping true during async load
    const jsonShield = new StampedeShield<{ n: number }>(new MemoryCacheAdapter());
    const next = vi.fn();
    const expFn = withExpressShield(jsonShield, async () => ({ n: 1 }), {
      key: (req) => `efn:${req.url ?? '/default'}`,
    });
    const listeners = new Map<string, Array<() => void>>();
    const emit = (ev: string) => {
      for (const fn of [...(listeners.get(ev) ?? [])]) fn();
    };
    const res1: ExpressResponseLike = {
      writableEnded: false,
      setHeader() {},
      end() {
        this.writableEnded = true;
        emit('close');
        emit('finish');
      },
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev)!.push(fn);
      },
      off(ev, fn) {
        listeners.set(ev, (listeners.get(ev) ?? []).filter((l) => l !== fn));
      },
    };
    await expFn({}, res1, next);
    expect(next).not.toHaveBeenCalled();

    // Express: omitted method + url, writableEnded flips true during load -> skips sending
    const expDefault = withExpressShield(jsonShield, async () => {
      res2.writableEnded = true;
      return { n: 2 };
    });
    const res2: ExpressResponseLike = {
      writableEnded: false,
      setHeader() {},
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev)!.push(fn);
      },
      off(ev, fn) {
        listeners.set(ev, (listeners.get(ev) ?? []).filter((l) => l !== fn));
      },
    };
    // Trigger finish before settlement to cover onFinish -> detach()
    const pendingExp = expDefault({}, res2, next);
    emit('finish');
    await pendingExp;
    expect(next).not.toHaveBeenCalled();

    // Fastify: omitted method + url -> falls back to req.raw.url and '/'
    const fastifyShield = new StampedeShield<{ n: number }>(new MemoryCacheAdapter());
    const fastifyReply: FastifyReplyLike = { header() {} };
    const fastifyHandler = withFastifyShield(fastifyShield, async () => ({ n: 3 }));
    expect(await fastifyHandler({ raw: { url: '/raw-path' } }, fastifyReply)).toEqual({ n: 3 });
    expect(await fastifyHandler({}, fastifyReply)).toEqual({ n: 3 });

    // Quoted escaped char in Cache-Control directive + string literal keys on Hono/Express/Fastify
    const escBypass = withWebShield(
      webShield,
      async () => Response.json({ esc: 1 }, { headers: { 'cache-control': 'ext="a\\"b", no-store' } }),
      { ttlMs: 5_000, key: 'esc-cache-ctrl' },
    );
    expect((await escBypass(new Request('https://example.com/esc1'))).headers.get('x-cache')).toBe('MISS');
    expect((await escBypass(new Request('https://example.com/esc2'))).headers.get('x-cache')).toBe('MISS');

    const unclosedQuote = withWebShield(
      webShield,
      async () => Response.json({ esc: 2 }, { headers: { 'cache-control': 'ext="a\\' } }),
      { ttlMs: 5_000, key: 'unclosed-quote' },
    );
    expect((await unclosedQuote(new Request('https://example.com/uq1'))).headers.get('x-cache')).toBe('MISS');
    expect((await unclosedQuote(new Request('https://example.com/uq2'))).headers.get('x-cache')).toBe('FRESH');

    const honoLiteral = withHonoShield(webShield, { ttlMs: 5_000, beta: 0, key: 'hono-literal-key' });
    const hLitCtx1: HonoContextLike = {
      req: { raw: new Request('https://hono.dev/lit-1') },
      res: new Response('placeholder'),
    };
    await honoLiteral(hLitCtx1, async () => { hLitCtx1.res = Response.json({ lit: true }); });
    expect(hLitCtx1.res.headers.get('x-cache')).toBe('MISS');
    const hLitCtx2: HonoContextLike = {
      req: { raw: new Request('https://hono.dev/lit-2') },
      res: new Response('placeholder'),
    };
    await honoLiteral(hLitCtx2, async () => { hLitCtx2.res = Response.json({ lit: false }); });
    expect(hLitCtx2.res.headers.get('x-cache')).toBe('FRESH');

    const expLiteral = withExpressShield(jsonShield, async () => ({ n: 4 }), { key: 'exp-literal-key' });
    const expHeaders: Record<string, string> = {};
    const expResLit: ExpressResponseLike = {
      writableEnded: false,
      setHeader(name, value) { expHeaders[name.toLowerCase()] = String(value); },
      end() { this.writableEnded = true; },
    };
    await expLiteral({ method: 'GET', url: '/u' }, expResLit, next);
    expect(expHeaders['x-cache']).toBe('MISS');

    const expUrlFallback = withExpressShield(jsonShield, async () => ({ n: 5 }));
    await expUrlFallback({ method: 'GET', url: '/only-url' }, {
      writableEnded: false,
      setHeader() {},
      end() { this.writableEnded = true; },
    }, next);

    const fastifyLiteral = withFastifyShield(fastifyShield, async () => ({ n: 6 }), { key: 'fastify-literal-key' });
    expect(await fastifyLiteral({ method: 'GET', url: '/fast' }, fastifyReply)).toEqual({ n: 6 });
    expect(await fastifyLiteral({ method: 'GET', url: '/fast-2' }, fastifyReply)).toEqual({ n: 6 });

    // Hono with request.body !== null skips re-binding signal so sharedRequest === previousRequest
    const honoPostMw = withHonoShield(webShield, { ttlMs: 5_000, methods: ['POST'], key: 'hono-post-body' });
    const postRaw = new Request('https://hono.dev/post-body', { method: 'POST', body: 'payload' });
    const hPostCtx: HonoContextLike = { req: { raw: postRaw }, res: new Response('placeholder') };
    await honoPostMw(hPostCtx, async () => { hPostCtx.res = Response.json({ posted: true }); });
    expect(hPostCtx.res.headers.get('x-cache')).toBe('MISS');
  });
});
