import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryCacheAdapter,
  SingleFlight,
  StampedeShield,
} from '../../src/index.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function flushAsyncWork(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MemoryCacheAdapter', () => {
  it('supports numeric and object constructor signatures with default maxEntries = 1000', () => {
    expect(new MemoryCacheAdapter().maxEntries).toBe(1_000);
    expect(new MemoryCacheAdapter(25).maxEntries).toBe(25);
    expect(new MemoryCacheAdapter({ maxEntries: 50 }).maxEntries).toBe(50);
    expect(new MemoryCacheAdapter({}).maxEntries).toBe(1_000);
  });

  it('rejects non-positive or non-integer maxEntries', () => {
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new MemoryCacheAdapter(invalid)).toThrow(RangeError);
    }
  });

  it('validates pxMs, deletes when pxMs === 0, supports delete/clear, and evicts LRU entries', () => {
    const cache = new MemoryCacheAdapter<string>(2);
    const envelope = (value: string) => ({
      value,
      deltaMs: 1,
      expiry: Date.now() + 1_000,
      staleExpiry: Date.now() + 2_000,
    });

    expect(() => cache.set('bad', envelope('x'), -1)).toThrow(RangeError);

    cache.set('first', envelope('first'), 1_000);
    cache.set('second', envelope('second'), 1_000);
    expect(cache.get('first')?.value).toBe('first');
    cache.set('third', envelope('third'), 1_000);

    expect(cache.get('first')?.value).toBe('first');
    expect(cache.get('second')).toBeUndefined();
    expect(cache.get('third')?.value).toBe('third');

    cache.set('first', envelope('drop'), 0);
    expect(cache.get('first')).toBeUndefined();

    cache.delete('third');
    expect(cache.size).toBe(0);

    cache.set('k', envelope('v'), 1_000);
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it('evicts expired entries on .get() and .size access', async () => {
    const cache = new MemoryCacheAdapter<string>(10);
    const mkEnv = (v: string) => ({
      value: v,
      deltaMs: 1,
      expiry: Date.now() + 40,
      staleExpiry: Date.now() + 80,
    });

    cache.set('exp-a', mkEnv('a'), 40);
    cache.set('exp-b', mkEnv('b'), 40);
    expect(cache.size).toBe(2);

    await delay(90);

    expect(cache.size).toBe(0);
    expect(cache.get('exp-a')).toBeUndefined();
    expect(cache.get('exp-b')).toBeUndefined();
  });
});

describe('StampedeShield', () => {
  it('validates ttlMs, staleTtlMs, beta, timeoutMs, and maxFlightWindowMs options', async () => {
    const shield = new StampedeShield(new MemoryCacheAdapter());

    await expect(shield.getOrSet('k', async () => 'v', { ttlMs: -1 })).rejects.toThrow(RangeError);
    await expect(
      shield.getOrSet('k', async () => 'v', { ttlMs: 'bad' as unknown as number }),
    ).rejects.toThrow(TypeError);
    await expect(shield.getOrSet('k', async () => 'v', { staleTtlMs: -1 })).rejects.toThrow(RangeError);
    await expect(shield.getOrSet('k', async () => 'v', { beta: -1 })).rejects.toThrow(RangeError);
    await expect(shield.getOrSet('k', async () => 'v', { beta: Number.NaN })).rejects.toThrow(RangeError);
    await expect(
      shield.getOrSet('k', async () => 'v', { ttlMs: Number.MAX_VALUE, staleTtlMs: Number.MAX_VALUE }),
    ).rejects.toThrow(RangeError);
    await expect(shield.getOrSet('k', async () => 'v', { timeoutMs: -5 })).rejects.toThrow(RangeError);
    await expect(
      shield.getOrSet('k', async () => 'v', { maxFlightWindowMs: Number.POSITIVE_INFINITY }),
    ).rejects.toThrow(RangeError);
  });

  it('coalesces 50 cold cache misses into one loader call', async () => {
    const cache = new MemoryCacheAdapter<{ value: string }>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let loaderCalls = 0;

    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        shield.getOrSet(
          'cold-key',
          async () => {
            loaderCalls += 1;
            await delay(10);
            return { value: 'ready' };
          },
          { ttlMs: 1_000, staleTtlMs: 1_000 },
        ),
      ),
    );

    expect(loaderCalls).toBe(1);
    expect(results).toHaveLength(50);
    expect(results.every((result) => result.value === 'ready')).toBe(true);
    expect(cache.size).toBe(1);
  });

  it('refreshes early with XFetch once while readers receive the cached value immediately', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let loaderCalls = 0;
    let releaseRefresh!: (value: string) => void;
    const refresh = new Promise<string>((resolve) => {
      releaseRefresh = resolve;
    });

    const loader = async (): Promise<string> => {
      loaderCalls += 1;
      if (loaderCalls === 1) {
        return 'cached';
      }
      return refresh;
    };

    await shield.getOrSet('xfetch-key', loader, { ttlMs: 1_000, staleTtlMs: 1_000 });
    const envelope = cache.get('xfetch-key')!;
    const now = vi.spyOn(Date, 'now').mockReturnValue(envelope.expiry - 1);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);

    const readers = await Promise.all(
      Array.from({ length: 20 }, () =>
        shield.getOrSet('xfetch-key', loader, { ttlMs: 1_000, staleTtlMs: 1_000 }),
      ),
    );

    expect(readers).toEqual(Array.from({ length: 20 }, () => 'cached'));
    await flushAsyncWork();
    expect(loaderCalls).toBe(2);

    releaseRefresh('refreshed');
    await flushAsyncWork();
    expect(cache.get('xfetch-key')?.value).toBe('refreshed');
    expect(loaderCalls).toBe(2);

    now.mockRestore();
    random.mockRestore();
  });

  it('prevents NaN traps in XFetch and respects beta=0', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let calls = 0;

    await shield.getOrSet('nan-key', async () => {
      calls += 1;
      return 'v1';
    }, { ttlMs: 10_000, staleTtlMs: 10_000, beta: 1 });

    const envelope = cache.get('nan-key')!;
    expect(envelope.deltaMs).toBeGreaterThanOrEqual(1);

    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.spyOn(Date, 'now').mockReturnValue(envelope.expiry - 1);
    await expect(
      shield.getOrSet('nan-key', async () => {
        calls += 1;
        return 'v2';
      }, { ttlMs: 10_000, staleTtlMs: 10_000, beta: 0 }),
    ).resolves.toBe('v1');
    expect(calls).toBe(1);
  });

  it('Bug 2.1: 100 stale reads trigger exactly 1 background loader and foreground cold misses coalesce', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let loaderCalls = 0;

    await shield.getOrSet('stampede-key', async () => {
      loaderCalls += 1;
      return 'initial';
    }, { ttlMs: 100, staleTtlMs: 5_000 });

    const envelope = cache.get('stampede-key')!;
    const mockNow = vi.spyOn(Date, 'now').mockReturnValue(envelope.expiry + 1);

    let resolveRefresh!: (v: string) => void;
    const refreshPromise = new Promise<string>((r) => { resolveRefresh = r; });

    const results = await Promise.all(
      Array.from({ length: 100 }, () =>
        shield.getOrSet('stampede-key', async () => {
          loaderCalls += 1;
          return refreshPromise;
        }, { ttlMs: 100, staleTtlMs: 5_000 }),
      ),
    );

    expect(results.every((r) => r === 'initial')).toBe(true);
    await flushAsyncWork();
    expect(loaderCalls).toBe(2);

    resolveRefresh('refreshed');
    await flushAsyncWork();
    mockNow.mockRestore();

    // Hard expired key coalesces concurrent cold misses into one load
    await delay(150);
    let coldCalls = 0;
    const coldResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        shield.getOrSet('expired-key', async () => {
          coldCalls += 1;
          await delay(15);
          return 'v2';
        }, { ttlMs: 50, staleTtlMs: 100 }),
      ),
    );
    expect(coldCalls).toBe(1);
    expect(coldResults.every((r) => r === 'v2')).toBe(true);
  });

  it('serves stale data when background refresh fails, reports error, and prevents unhandled rejections', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache, new SingleFlight());
    const failure = new Error('upstream unavailable');
    const onBackgroundError = vi.fn().mockImplementation(() => {
      throw new Error('handler throw must be swallowed');
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);

    try {
      await shield.getOrSet('stale-key', async () => 'stale-value', {
        ttlMs: 100,
        staleTtlMs: 1_000,
      });

      const envelope = cache.get('stale-key')!;
      vi.spyOn(Date, 'now').mockReturnValue(envelope.expiry + 1);

      await expect(
        shield.getOrSet(
          'stale-key',
          async () => { throw failure; },
          { ttlMs: 100, staleTtlMs: 1_000, onBackgroundError },
        ),
      ).resolves.toBe('stale-value');

      await shield.getOrSet('stale-no-hook', async () => 'v1', {
        ttlMs: 100,
        staleTtlMs: 1_000,
      });
      const envNoHook = cache.get('stale-no-hook')!;
      vi.spyOn(Date, 'now').mockReturnValue(envNoHook.expiry + 1);
      await expect(
        shield.getOrSet('stale-no-hook', async () => { throw new Error('silent fail'); }, {
          ttlMs: 100,
          staleTtlMs: 1_000,
        }),
      ).resolves.toBe('v1');

      await flushAsyncWork();
      await delay(30);

      expect(onBackgroundError).toHaveBeenCalledWith(failure, 'stale-key');
      expect(cache.get('stale-key')?.value).toBe('stale-value');
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('passes pxMs = ttlMs + staleTtlMs and complete ShieldEnvelope to CacheAdapter.set()', async () => {
    const mockCache = {
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const shield = new StampedeShield(mockCache, new SingleFlight());

    await shield.getOrSet('fields-key', async () => ({ data: 42 }), {
      ttlMs: 30_000,
      staleTtlMs: 120_000,
    });

    expect(mockCache.set).toHaveBeenCalledOnce();
    const [, envelope, pxMs] = mockCache.set.mock.calls[0];
    expect(pxMs).toBe(150_000);
    expect(envelope.value).toEqual({ data: 42 });
    expect(envelope.deltaMs).toBeGreaterThanOrEqual(1);
    expect(envelope.staleExpiry).toBe(envelope.expiry + 120_000);
  });

  it('supports shouldCache, dynamic ttlMs, and waitUntil hooks', async () => {
    const cache = new MemoryCacheAdapter<string | null>();
    const shield = new StampedeShield(cache, new SingleFlight());
    let calls = 0;

    // shouldCache false
    expect(
      await shield.getOrSet('miss-key', async () => { calls++; return null; }, {
        ttlMs: 10_000,
        shouldCache: (v) => v !== null,
      }),
    ).toBeNull();
    expect(cache.size).toBe(0);

    // dynamic ttlMs returning 0 skips cache
    await shield.getOrSet('zero-ttl', async () => { calls++; return 'tmp'; }, {
      ttlMs: () => 0,
    });
    expect(cache.size).toBe(0);

    // dynamic ttlMs conditional durations
    await shield.getOrSet('short-null', async () => null, {
      ttlMs: (v) => (v === null ? 100 : 60_000),
    });
    await shield.getOrSet('long-real', async () => 'data', {
      ttlMs: (v) => (v === null ? 100 : 60_000),
    });
    expect(cache.get('short-null')!.expiry).toBeLessThanOrEqual(Date.now() + 120);
    expect(cache.get('long-real')!.expiry).toBeGreaterThan(Date.now() + 50_000);

    // dynamic ttlMs negative throws RangeError
    await expect(
      shield.getOrSet('neg', async () => 'x', { ttlMs: () => -5 }),
    ).rejects.toThrow(RangeError);

    // waitUntil captures stale refresh promise, skipped on fresh hit
    const captured: Promise<unknown>[] = [];
    cache.set('wk', {
      value: 'stale',
      deltaMs: 1,
      expiry: Date.now() - 1,
      staleExpiry: Date.now() + 10_000,
    }, 10_000);
    expect(
      await shield.getOrSet('wk', async () => 'fresh', {
        ttlMs: 10_000,
        staleTtlMs: 10_000,
        waitUntil: (p) => captured.push(p),
      }),
    ).toBe('stale');
    expect(captured).toHaveLength(1);
    await captured[0];
    expect(cache.get('wk')?.value).toBe('fresh');

    const freshCaptured: Promise<unknown>[] = [];
    await shield.getOrSet('wk', async () => 'never', {
      ttlMs: 10_000,
      staleTtlMs: 10_000,
      beta: 0,
      waitUntil: (p) => freshCaptured.push(p),
    });
    expect(freshCaptured).toHaveLength(0);
    expect(calls).toBe(2);
  });

  it('softPurge marks fresh window expired, prevents pre-purge overwrite, and avoids ABA race', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache);

    await expect(shield.softPurge('missing')).resolves.toBeUndefined();

    // Expired stale entry gets deleted instead of re-stored
    cache.set('exp', {
      value: 'old',
      deltaMs: 1,
      expiry: Date.now() - 200,
      staleExpiry: Date.now() - 100,
    }, 50_000);
    await shield.softPurge('exp');
    expect(cache.get('exp')).toBeUndefined();

    // Epoch race guard during foreground load when softPurge runs mid-load (before cache.set)
    let releaseFg!: (v: string) => void;
    const fgGate = new Promise<string>((r) => { releaseFg = r; });
    const fgLoad = shield.getOrSet('fg-epoch', () => fgGate, { ttlMs: 60_000 });
    await flushAsyncWork();
    await shield.softPurge('fg-epoch');
    releaseFg('pre-purge-fg');
    await expect(fgLoad).resolves.toBe('pre-purge-fg');
    expect(cache.get('fg-epoch')).toBeUndefined();

    // Epoch race guard: pre-purge background refresh must not overwrite post-purge fresh state
    let releaseStale!: (v: string) => void;
    let releaseFresh!: (v: string) => void;
    const staleGate = new Promise<string>((r) => { releaseStale = r; });
    const freshGate = new Promise<string>((r) => { releaseFresh = r; });

    await shield.getOrSet('item:1', async () => 'v0', { ttlMs: 100, staleTtlMs: 5_000 });
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(cache.get('item:1')!.expiry + 1);

    let callNo = 0;
    const loader = async () => {
      callNo += 1;
      return callNo === 1 ? staleGate : freshGate;
    };

    await expect(shield.getOrSet('item:1', loader, { ttlMs: 60_000, staleTtlMs: 5_000 })).resolves.toBe('v0');
    await flushAsyncWork();

    await shield.softPurge('item:1');
    await expect(shield.getOrSet('item:1', loader, { ttlMs: 60_000, staleTtlMs: 5_000 })).resolves.toBe('v0');
    await flushAsyncWork();
    expect(callNo).toBe(2);

    releaseStale('v1-stale');
    await flushAsyncWork();
    expect(cache.get('item:1')?.value).toBe('v0');
    expect(cache.get('item:1')?.expiry).toBe(0);

    // Reading while #2 is in flight must coalesce with #2 instead of starting #3 (ABA backgroundRefreshes guard)
    await expect(shield.getOrSet('item:1', loader, { ttlMs: 60_000, staleTtlMs: 5_000 })).resolves.toBe('v0');
    expect(callNo).toBe(2);

    releaseFresh('v2-fresh');
    await flushAsyncWork();
    expect(cache.get('item:1')?.value).toBe('v2-fresh');
    nowSpy.mockRestore();
  });

  it('fails open on cache errors when onCacheError is provided across getOrSetWithMeta and softPurge', async () => {
    const ops: string[] = [];
    const brokenGetSetCache = {
      get: vi.fn().mockRejectedValue(new Error('redis read timeout')),
      set: vi.fn().mockRejectedValue(new Error('redis write readonly')),
      delete: vi.fn().mockRejectedValue(new Error('redis del failed')),
    };
    const shield = new StampedeShield<string>(brokenGetSetCache);
    let loaderCalls = 0;

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        shield.getOrSetWithMeta(
          'resilient-key',
          async () => {
            loaderCalls += 1;
            await delay(10);
            return 'db-value';
          },
          {
            ttlMs: 30_000,
            staleTtlMs: 60_000,
            onCacheError: (_err, op) => {
              ops.push(op);
              throw new Error('hook error must be swallowed');
            },
          },
        ),
      ),
    );

    expect(loaderCalls).toBe(1);
    expect(results.every((r) => r.value === 'db-value' && r.status === 'miss' && r.cacheError)).toBe(true);
    expect(ops).toContain('get');
    expect(ops).toContain('set');

    // Without onCacheError, cache errors propagate
    await expect(shield.getOrSet('strict-key', async () => 'fallback')).rejects.toThrow('redis read timeout');
    await expect(shield.softPurge('strict-key')).rejects.toThrow('redis read timeout');

    // softPurge fail-open for get
    const softOps: string[] = [];
    await expect(
      shield.softPurge('k', { onCacheError: (_e, op) => { softOps.push(op); } }),
    ).resolves.toBeUndefined();
    expect(softOps).toEqual(['get']);

    // softPurge fail-open and rethrow for set
    const staleBrokenWrite = {
      get: vi.fn().mockResolvedValue({
        value: 'v',
        deltaMs: 1,
        expiry: Date.now() + 1_000,
        staleExpiry: Date.now() + 5_000,
      }),
      set: vi.fn().mockRejectedValue(new Error('write err')),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const shieldWriteErr = new StampedeShield<string>(staleBrokenWrite);
    await expect(shieldWriteErr.softPurge('k')).rejects.toThrow('write err');
    const writeFailOps: string[] = [];
    await shieldWriteErr.softPurge('k', { onCacheError: (_e, op) => { writeFailOps.push(op); } });
    expect(writeFailOps).toEqual(['set']);

    // softPurge fail-open and rethrow for delete when expired
    const expiredDeleteFail = {
      get: vi.fn().mockResolvedValue({
        value: 'old',
        deltaMs: 1,
        expiry: Date.now() - 200,
        staleExpiry: Date.now() - 100,
      }),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockRejectedValue(new Error('del err')),
    };
    const shieldDelErr = new StampedeShield<string>(expiredDeleteFail);
    await expect(shieldDelErr.softPurge('k')).rejects.toThrow('del err');
    const delFailOps: string[] = [];
    await shieldDelErr.softPurge('k', { onCacheError: (_e, op) => { delFailOps.push(op); } });
    expect(delFailOps).toEqual(['delete']);
  });

  it('isolates default SingleFlight instances across shields and respects per-caller AbortSignal', async () => {
    const userShield = new StampedeShield<{ kind: string }>(new MemoryCacheAdapter());
    const productShield = new StampedeShield<{ kind: string }>(new MemoryCacheAdapter());
    let releaseUser!: () => void;
    const userGate = new Promise<void>((resolve) => { releaseUser = resolve; });

    const userPromise = userShield.getOrSet('42', async () => {
      await userGate;
      return { kind: 'user' };
    });
    await expect(productShield.getOrSet('42', async () => ({ kind: 'product' }))).resolves.toEqual({
      kind: 'product',
    });
    releaseUser();
    await expect(userPromise).resolves.toEqual({ kind: 'user' });

    // Pre-aborted caller signal
    const acPre = new AbortController();
    acPre.abort(new Error('aborted early'));
    await expect(
      userShield.getOrSet('pre', async () => ({ kind: 'x' }), { signal: acPre.signal }),
    ).rejects.toThrow('aborted early');

    // Aborted while cache.get() is awaiting
    const slowCache = {
      get: async () => {
        await delay(20);
        return undefined;
      },
      set: async () => undefined,
      delete: async () => undefined,
    };
    const acDuringGet = new AbortController();
    const slowShield = new StampedeShield<string>(slowCache);
    const pendingDuringGet = slowShield.getOrSet('k', async () => 'val', { signal: acDuringGet.signal });
    acDuringGet.abort(new Error('aborted during get'));
    await expect(pendingDuringGet).rejects.toThrow('aborted during get');

    // Background refresh never inherits triggering caller HTTP AbortSignal
    const bgCache = new MemoryCacheAdapter<string>();
    bgCache.set('bg-sig', {
      value: 'stale',
      deltaMs: 1,
      expiry: Date.now() - 1,
      staleExpiry: Date.now() + 10_000,
    }, 10_000);
    const acStaleCaller = new AbortController();
    const bgShield = new StampedeShield<string>(bgCache);
    let bgSignalAborted = false;
    let releaseBg!: (v: string) => void;
    const bgGate = new Promise<string>((r) => { releaseBg = r; });

    const res = await bgShield.getOrSet('bg-sig', (sig) => {
      sig.addEventListener('abort', () => { bgSignalAborted = true; });
      return bgGate;
    }, { ttlMs: 10_000, staleTtlMs: 10_000, signal: acStaleCaller.signal });
    expect(res).toBe('stale');

    acStaleCaller.abort(new Error('client closed socket after stale hit'));
    await flushAsyncWork();
    expect(bgSignalAborted).toBe(false);
    releaseBg('fresh-after-client-close');
    await flushAsyncWork();
    expect(bgCache.get('bg-sig')?.value).toBe('fresh-after-client-close');
  });

  it('reports getOrSetWithMeta fresh, stale, miss, shared, and coalescedCount fields accurately', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache);
    let calls = 0;
    let releaseRefresh!: (v: string) => void;
    const refreshGate = new Promise<string>((r) => { releaseRefresh = r; });

    const loader = async (): Promise<string> => {
      calls += 1;
      return calls === 1 ? 'v1' : refreshGate;
    };

    const [miss1] = await Promise.all([
      shield.getOrSetWithMeta('meta', loader, { ttlMs: 1_000, staleTtlMs: 5_000 }),
      shield.getOrSetWithMeta('meta', loader, { ttlMs: 1_000, staleTtlMs: 5_000 }),
    ]);
    expect(miss1).toEqual({
      value: 'v1',
      status: 'miss',
      revalidated: false,
      shared: true,
      coalescedCount: 2,
      cacheError: false,
    });

    const freshHit = await shield.getOrSetWithMeta('meta', loader, {
      ttlMs: 1_000,
      staleTtlMs: 5_000,
      beta: 0,
    });
    expect(freshHit.status).toBe('fresh');
    expect(freshHit.revalidated).toBe(false);

    await shield.softPurge('meta');
    const staleReads = await Promise.all([
      shield.getOrSetWithMeta('meta', loader, { ttlMs: 1_000, staleTtlMs: 5_000 }),
      shield.getOrSetWithMeta('meta', loader, { ttlMs: 1_000, staleTtlMs: 5_000 }),
    ]);
    expect(staleReads.every((r) => r.status === 'stale' && r.value === 'v1')).toBe(true);
    expect(staleReads.filter((r) => r.revalidated)).toHaveLength(1);

    releaseRefresh('v2');
    await flushAsyncWork();
    expect(cache.get('meta')?.value).toBe('v2');
  });
});
