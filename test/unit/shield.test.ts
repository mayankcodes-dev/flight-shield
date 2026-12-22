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


  it.each([{ maxEntries: 2 }, { maxEntries: 2, maxBytes: 1_000 }])('reclaims expired entries before evicting a live LRU entry at maxEntries (%j)', (options) => {
    const cache = new MemoryCacheAdapter<string>(options);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const envelope = (value: string, ttl: number) => ({
      value,
      deltaMs: 1,
      expiry: Date.now() + ttl,
      staleExpiry: Date.now() + ttl,
    });

    cache.set('live', envelope('keep', 60_000), 60_000);
    cache.set('expired', envelope('dead', 1), 1);
    clock.mockReturnValue(1_002);
    cache.set('fresh', envelope('new', 60_000), 60_000);

    expect(cache.get('live')?.value).toBe('keep');
    expect(cache.get('expired')).toBeUndefined();
    expect(cache.get('fresh')?.value).toBe('new');
    expect(cache.size).toBe(2);
    expect(cache.byteSize).toBe(16);
  });

  it('checks hard expiry without promoting entries, including falsey cached values', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const cache = new MemoryCacheAdapter<string>(2);
    const envelope = (value: string) => ({
      value,
      deltaMs: 1,
      expiry: 1_002,
      staleExpiry: 1_010,
    });
    expect(cache.has('missing')).toBe(false);
    cache.set('old', envelope(''), 10);
    cache.set('recent', envelope('value'), 10);

    clock.mockReturnValue(1_003);
    expect(cache.has('old')).toBe(true);
    cache.set('new', envelope('next'), 10);
    expect(cache.has('old')).toBe(false);
    expect(cache.has('recent')).toBe(true);

    clock.mockReturnValue(1_010);
    expect(cache.has('recent')).toBe(false);
    expect(cache.has('recent')).toBe(false);
    expect(cache.keys()).toEqual(['new']);
    expect(cache.size).toBe(1);
    expect(cache.byteSize).toBe(7);
  });

  it('returns a snapshot of live keys in LRU-to-MRU order and prunes expired entries', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const cache = new MemoryCacheAdapter<string>({ maxEntries: 3, sizeOf: () => 10 });
    const envelope = (value: string) => ({
      value,
      deltaMs: 1,
      expiry: 1_001,
      staleExpiry: 2_000,
    });
    expect(cache.keys()).toEqual([]);
    cache.set('old', envelope('a'), 100);
    cache.set('expired', envelope('b'), 10);
    cache.set('recent', envelope('c'), 100);
    expect(cache.keys()).toEqual(['old', 'expired', 'recent']);

    clock.mockReturnValue(1_010);
    const snapshot = cache.keys();
    expect(snapshot).toEqual(['old', 'recent']);
    expect(cache.byteSize).toBe(20);
    expect(cache.size).toBe(2);
    snapshot.reverse();
    snapshot.push('unrelated');
    expect(cache.keys()).toEqual(['old', 'recent']);

    expect(cache.get('old')?.value).toBe('a');
    expect(cache.keys()).toEqual(['recent', 'old']);
    cache.set('third', envelope('d'), 100);
    cache.set('fourth', envelope('e'), 100);
    expect(cache.keys()).toEqual(['old', 'third', 'fourth']);
    expect(cache.has('recent')).toBe(false);
    expect(cache.byteSize).toBe(30);
    cache.clear();
    expect(cache.keys()).toEqual([]);
  });

  it.each(['sieve', 's3-fifo'] as const)('has does not promote entries under %s', (evictionPolicy) => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const cache = new MemoryCacheAdapter<string>({ maxEntries: 2, evictionPolicy });
    const envelope = (value: string) => ({
      value, deltaMs: 1, expiry: 2_000, staleExpiry: 2_000,
    });
    cache.set('a', envelope('a'), 1_000);
    cache.set('b', envelope('b'), 1_000);
    expect(cache.has('a')).toBe(true);
    cache.set('c', envelope('c'), 1_000);
    expect(cache.keys()).toEqual(['b', 'c']);
  });

  it.each(['sieve', 's3-fifo'] as const)('keys preserves insertion order and does not promote under %s', (evictionPolicy) => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const cache = new MemoryCacheAdapter<string>({ maxEntries: 2, evictionPolicy });
    const envelope = (value: string) => ({
      value, deltaMs: 1, expiry: 2_000, staleExpiry: 2_000,
    });
    cache.set('a', envelope('a'), 1_000);
    cache.set('b', envelope('b'), 1_000);
    expect(cache.get('a')?.value).toBe('a');
    expect(cache.keys()).toEqual(['a', 'b']);
    cache.set('c', envelope('c'), 1_000);
    expect(cache.keys()).toEqual(['a', 'c']);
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
    expect(cache.byteSize).toBe(0);
  });

  it('validates maxBytes and sizeOf, tracks byteSize accurately, evicts LRU by bytes, and skips oversized entries', async () => {
    for (const invalid of [0, -10, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new MemoryCacheAdapter({ maxBytes: invalid })).toThrow(RangeError);
    }

    const mkEnv = <T,>(value: T, pxMs = 1_000) => ({
      value,
      deltaMs: 1,
      expiry: Date.now() + pxMs,
      staleExpiry: Date.now() + pxMs,
    });

    // Default UTF-8 / JSON byte estimation + custom sizeOf
    const cache = new MemoryCacheAdapter<string>({ maxEntries: 100, maxBytes: 12 });
    expect(cache.maxBytes).toBe(12);

    // key 'a' (1B) + '12345' (5B) = 6B
    cache.set('a', mkEnv('12345'), 1_000);
    expect(cache.byteSize).toBe(6);

    // key 'b' (1B) + '12345' (5B) = 6B -> total 12B
    cache.set('b', mkEnv('12345'), 1_000);
    expect(cache.byteSize).toBe(12);

    // Access 'a' so 'b' becomes LRU
    expect(cache.get('a')?.value).toBe('12345');

    // Insert 'c' (1B + 4B = 5B) -> evicts 'b', keeps 'a' (6B) + 'c' (5B) = 11B
    cache.set('c', mkEnv('1234'), 1_000);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')?.value).toBe('12345');
    expect(cache.get('c')?.value).toBe('1234');
    expect(cache.byteSize).toBe(11);

    // Overwrite 'a' with an oversized value (1B + 20B = 21B > 12B) -> removes old 'a', skips insert
    cache.set('a', mkEnv('x'.repeat(20)), 1_000);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.byteSize).toBe(5);

    // pxMs === 0 removes entry and updates byteSize
    cache.set('c', mkEnv('drop'), 0);
    expect(cache.byteSize).toBe(0);

    // Expired entries are purged before evicting live entries
    cache.set('exp', mkEnv('123456', 25), 25); // 9B
    await delay(40);
    cache.set('live', mkEnv('123456', 1_000), 1_000); // 10B (would evict if expired wasn't purged)
    expect(cache.size).toBe(1);
    expect(cache.byteSize).toBe(10);
    cache.delete('live');
    expect(cache.byteSize).toBe(0);

    // Delete missing key is safe no-op
    cache.delete('missing');
    expect(cache.byteSize).toBe(0);

    // Custom sizeOf validation and accounting
    const badSizeCache = new MemoryCacheAdapter<string>({
      maxBytes: 100,
      sizeOf: () => -1,
    });
    expect(() => badSizeCache.set('k', mkEnv('v'), 1_000)).toThrow(RangeError);

    const customCache = new MemoryCacheAdapter<{ payload: string }>({
      maxBytes: 10,
      sizeOf: (v) => v.payload.length,
    });
    customCache.set('k1', mkEnv({ payload: '123456' }), 1_000);
    customCache.set('k2', mkEnv({ payload: '123456' }), 1_000);
    expect(customCache.get('k1')).toBeUndefined();
    expect(customCache.byteSize).toBe(6);
    customCache.clear();
    expect(customCache.byteSize).toBe(0);
  });

  it('estimates bytes across UTF-8 multi-byte characters and diverse JS types without throwing', () => {
    const cache = new MemoryCacheAdapter<unknown>({ maxEntries: 50 });
    const mkEnv = (value: unknown) => ({
      value,
      deltaMs: 1,
      expiry: Date.now() + 1_000,
      staleExpiry: Date.now() + 2_000,
    });

    // Multi-byte UTF-8: 'é' (2B), '中' (3B), '😀' (4B), unpaired surrogate (3B)
    cache.set('u', mkEnv('aé中😀\ud800'), 1_000);
    expect(cache.byteSize).toBe(1 + (1 + 2 + 3 + 4 + 3));
    cache.clear();

    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    const samples: unknown[] = [
      null,
      undefined,
      true,
      42,
      123n,
      Symbol('s'),
      function sampleFn() {},
      new ArrayBuffer(8),
      new Uint8Array(4),
      { ok: true },
      circular,
    ];
    for (let i = 0; i < samples.length; i += 1) {
      cache.set(`k${i}`, mkEnv(samples[i]), 1_000);
    }
    expect(cache.size).toBe(samples.length);
    expect(cache.byteSize).toBeGreaterThan(20);
  });

  it('regression #31: preserves existing entry when sizeOf throws and accurately counts Map/Set bytes', () => {
    const mkEnv = <T,>(value: T) => ({
      value,
      deltaMs: 1,
      expiry: Date.now() + 5_000,
      staleExpiry: Date.now() + 10_000,
    });

    let shouldThrow = false;
    const cache = new MemoryCacheAdapter<string>({
      maxBytes: 100,
      sizeOf: (v) => {
        if (shouldThrow) throw new Error('sizeOf exploded');
        return v.length;
      },
    });
    cache.set('keep', mkEnv('safe-value'), 5_000);
    shouldThrow = true;
    expect(() => cache.set('keep', mkEnv('bad'), 5_000)).toThrow('sizeOf exploded');
    expect(cache.get('keep')?.value).toBe('safe-value');
    expect(cache.byteSize).toBe(10);

    // Map / Set must NOT collapse to 2 bytes ('{}')
    const colCache = new MemoryCacheAdapter<unknown>({ maxBytes: 50 });
    const bigMap = new Map<string, string>([['k', 'x'.repeat(100)]]);
    const bigSet = new Set<string>(['y'.repeat(100)]);
    colCache.set('m', mkEnv(bigMap), 5_000);
    colCache.set('s', mkEnv(bigSet), 5_000);
    expect(colCache.get('m')).toBeUndefined();
    expect(colCache.get('s')).toBeUndefined();
    expect(colCache.byteSize).toBe(0);

    const smallMap = new Map<string, unknown>([['a', '12345']]);
    const cyclicMap = new Map<string, unknown>();
    cyclicMap.set('self', cyclicMap);
    const cyclicSet = new Set<unknown>();
    cyclicSet.add(cyclicSet);
    colCache.set('ok-map', mkEnv(smallMap), 5_000);
    colCache.set('cy-map', mkEnv(cyclicMap), 5_000);
    colCache.set('cy-set', mkEnv(cyclicSet), 5_000);
    expect(colCache.get('ok-map')).toBeDefined();
    expect(colCache.byteSize).toBeGreaterThanOrEqual(12);
  });

  it('regression #43: measures BigInt, circular, Error and class payloads instead of String(value)', () => {
    const mkEnv = <T,>(value: T) => ({
      value,
      deltaMs: 1,
      expiry: Date.now() + 5_000,
      staleExpiry: Date.now() + 10_000,
    });
    const big = 'x'.repeat(50_000);
    const cache = new MemoryCacheAdapter<unknown>({ maxBytes: 200 });

    cache.set('bigint', mkEnv({ id: 1n, data: big }), 5_000);
    expect(cache.get('bigint')).toBeUndefined();

    const circular: Record<string, unknown> = { data: big };
    circular.self = circular;
    cache.set('circular', mkEnv(circular), 5_000);
    expect(cache.get('circular')).toBeUndefined();

    cache.set('error', mkEnv(new Error(big)), 5_000);
    expect(cache.get('error')).toBeUndefined();

    class Payload {
      constructor(
        readonly id: bigint,
        readonly note: string,
      ) {}
    }
    cache.set('class', mkEnv(new Payload(1n, big)), 5_000);
    expect(cache.get('class')).toBeUndefined();
    expect(cache.byteSize).toBe(0);

    // Shared references are counted once, and a small value JSON.stringify
    // cannot serialize is still accepted.
    const shared = { id: 1n, label: 'small' };
    cache.set('shared', mkEnv({ left: shared, right: shared }), 5_000);
    expect(cache.get('shared')).toBeDefined();
    expect(cache.byteSize).toBeGreaterThan(0);

    // Built-ins with state in internal slots still get a real measurement.
    const wide = new MemoryCacheAdapter<unknown>({ maxBytes: 10_000 });
    wide.set(
      'builtins',
      mkEnv({
        date: new Date(0),
        regexp: /abc/gi,
        err: new Error('boom'),
        map: new Map([['a', 1]]),
        set: new Set([1]),
        view: new Uint8Array([1, 2, 3]),
      }),
      5_000,
    );
    expect(wide.get('builtins')).toBeDefined();
    expect(wide.byteSize).toBeGreaterThan(20);
  });

  it('regression #87: measures URL, URLSearchParams, and Headers bytes and skips oversize entries', () => {
    const mkEnv = <T,>(value: T) => ({
      value,
      deltaMs: 1,
      expiry: Date.now() + 5_000,
      staleExpiry: Date.now() + 10_000,
    });
    const big = 'x'.repeat(2_000);
    const limited = new MemoryCacheAdapter<unknown>({ maxBytes: 128 });

    limited.set('u', mkEnv(new URL(`https://example.com/${big}`)), 5_000);
    limited.set('p', mkEnv(new URLSearchParams({ payload: big })), 5_000);
    limited.set('h', mkEnv(new Headers({ 'x-payload': big })), 5_000);
    expect(limited.size).toBe(0);
    expect(limited.byteSize).toBe(0);

    const exact = new MemoryCacheAdapter<unknown>({ maxBytes: 1_000 });
    const url = new URL('https://example.com/a');
    exact.set('u', mkEnv(url), 5_000);
    expect(exact.byteSize).toBe(1 + Buffer.byteLength(url.href, 'utf8'));
    exact.clear();

    const params = new URLSearchParams([
      ['a', '1'],
      ['a', 'é'],
    ]);
    exact.set('p', mkEnv(params), 5_000);
    expect(exact.byteSize).toBe(1 + Buffer.byteLength('a1aé', 'utf8'));
    exact.clear();

    const headers = new Headers({ 'X-Note': 'café' });
    exact.set('h', mkEnv(headers), 5_000);
    expect(exact.byteSize).toBe(1 + Buffer.byteLength('x-notecafé', 'utf8'));
    exact.clear();

    // Attached own enumerable properties are included and cycles terminate cleanly.
    const tagged = new URL('https://example.com/') as URL & { tag?: string; self?: unknown };
    tagged.tag = 'ok';
    tagged.self = tagged;
    exact.set('t', mkEnv(tagged), 5_000);
    expect(exact.byteSize).toBe(
      1 + Buffer.byteLength(tagged.href, 'utf8') + Buffer.byteLength('tagokself', 'utf8'),
    );
    exact.clear();

    // Nested and shared references are counted once.
    const shared = new Headers({ 'x-id': 'abc' });
    exact.set('s', mkEnv({ left: shared, right: shared }), 5_000);
    expect(exact.byteSize).toBe(
      1 + Buffer.byteLength('left', 'utf8') + Buffer.byteLength('x-idabc', 'utf8') + Buffer.byteLength('right', 'utf8'),
    );
  });

  it('regression #88: accounts for SharedArrayBuffer.byteLength in maxBytes and byteSize', () => {
    const mkEnv = <T,>(value: T) => ({
      value,
      deltaMs: 1,
      expiry: Date.now() + 5_000,
      staleExpiry: Date.now() + 10_000,
    });

    const limited = new MemoryCacheAdapter<unknown>({ maxBytes: 128 });
    limited.set('big', mkEnv(new SharedArrayBuffer(1_024)), 5_000);
    expect(limited.size).toBe(0);
    expect(limited.byteSize).toBe(0);

    const small = new SharedArrayBuffer(16);
    limited.set('s', mkEnv(small), 5_000);
    expect(limited.size).toBe(1);
    expect(limited.byteSize).toBe(1 + 16);

    limited.set('nested', mkEnv({ buf: new SharedArrayBuffer(20) }), 5_000);
    expect(limited.size).toBe(2);
    expect(limited.byteSize).toBe(1 + 16 + 6 + 3 + 20);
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

  it('tracks StampedeShield getStats() / resetStats() across fresh, stale, miss, XFetch, background errors, and cache errors', async () => {
    const backing = new MemoryCacheAdapter<string>();
    let failGet = false;
    let failSet = false;
    const flakyAdapter = {
      get: (k: string) => {
        if (failGet) throw new Error('get boom');
        return backing.get(k);
      },
      set: (k: string, env: { value: string; deltaMs: number; expiry: number; staleExpiry: number }, px: number) => {
        if (failSet) throw new Error('set boom');
        backing.set(k, env, px);
      },
      delete: (k: string) => backing.delete(k),
    };
    const shield = new StampedeShield(flakyAdapter);

    expect(shield.getStats()).toEqual({
      freshHits: 0,
      staleHits: 0,
      misses: 0,
      backgroundRefreshes: 0,
      backgroundErrors: 0,
      cacheErrors: 0,
      hitRatio: 0,
    });

    // Miss
    await shield.getOrSet('s', async () => 'v1', { ttlMs: 1_000, staleTtlMs: 5_000 });
    // Fresh hit
    await shield.getOrSet('s', async () => 'v1', { ttlMs: 1_000, staleTtlMs: 5_000, beta: 0 });
    // Soft purge + stale hit with failing background refresh
    await shield.softPurge('s');
    const bgErr = vi.fn();
    const staleVal = await shield.getOrSet('s', async () => {
      throw new Error('bg fail');
    }, { ttlMs: 1_000, staleTtlMs: 5_000, onBackgroundError: bgErr });
    expect(staleVal).toBe('v1');
    await flushAsyncWork();
    expect(bgErr).toHaveBeenCalledTimes(1);

    // Fail-open cache get + set errors
    failGet = true;
    failSet = true;
    const cacheErr = vi.fn();
    const fallbackVal = await shield.getOrSet('s2', async () => 'fallback', {
      ttlMs: 1_000,
      onCacheError: cacheErr,
    });
    expect(fallbackVal).toBe('fallback');
    expect(cacheErr).toHaveBeenCalledTimes(2);

    const stats = shield.getStats();
    expect(stats.freshHits).toBe(1);
    expect(stats.staleHits).toBe(1);
    expect(stats.misses).toBe(2);
    expect(stats.backgroundRefreshes).toBe(1);
    expect(stats.backgroundErrors).toBe(1);
    expect(stats.cacheErrors).toBe(2);
    expect(stats.hitRatio).toBeCloseTo(0.5);

    // Synchronous throw from mocked singleFlight.do increments backgroundErrors
    failGet = false;
    failSet = false;
    await shield.softPurge('s');
    const origDo = shield.singleFlight.do.bind(shield.singleFlight);
    vi.spyOn(shield.singleFlight, 'do').mockImplementationOnce(() => {
      throw new Error('sync sf fail');
    });
    await shield.getOrSet('s', async () => 'never', { ttlMs: 1_000, staleTtlMs: 5_000 });
    expect(shield.getStats().backgroundErrors).toBe(2);
    vi.spyOn(shield.singleFlight, 'do').mockImplementation(origDo);

    shield.resetStats();
    expect(shield.getStats()).toEqual({
      freshHits: 0,
      staleHits: 0,
      misses: 0,
      backgroundRefreshes: 0,
      backgroundErrors: 0,
      cacheErrors: 0,
      hitRatio: 0,
    });
  });

  it('supports softTimeoutMs stale-fallback racing without aborting background refreshes', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache);

    await expect(
      shield.getOrSet('k', async () => 'v', { softTimeoutMs: -5 }),
    ).rejects.toThrow(RangeError);

    // Seed and softPurge entry
    await shield.getOrSet('st', async () => 'v1', { ttlMs: 1_000, staleTtlMs: 5_000 });
    await shield.softPurge('st');

    // 1. softTimeoutMs: 0 returns stale immediately and refreshes in background
    let releaseZero!: (v: string) => void;
    const zeroPromise = shield.getOrSetWithMeta(
      'st',
      () => new Promise<string>((r) => { releaseZero = r; }),
      { ttlMs: 1_000, staleTtlMs: 5_000, softTimeoutMs: 0 },
    );
    const zeroRes = await zeroPromise;
    expect(zeroRes.status).toBe('stale');
    expect(zeroRes.value).toBe('v1');
    expect(zeroRes.revalidated).toBe(true);
    releaseZero('v2');
    await flushAsyncWork();
    expect(cache.get('st')?.value).toBe('v2');

    // 2. Fast refresh within softTimeoutMs returns fresh value, coalescing concurrent callers
    await shield.softPurge('st');
    let fastCalls = 0;
    const fastLoader = async (): Promise<string> => {
      fastCalls += 1;
      await delay(15);
      return 'v3-fresh';
    };
    const [fastA, fastB] = await Promise.all([
      shield.getOrSetWithMeta('st', fastLoader, { ttlMs: 1_000, staleTtlMs: 5_000, softTimeoutMs: 200 }),
      shield.getOrSetWithMeta('st', fastLoader, { ttlMs: 1_000, staleTtlMs: 5_000, softTimeoutMs: 200 }),
    ]);
    expect(fastCalls).toBe(1);
    expect(fastA.status).toBe('fresh');
    expect(fastA.value).toBe('v3-fresh');
    expect(fastA.revalidated).toBe(true);
    expect(fastB.status).toBe('fresh');
    expect(fastB.value).toBe('v3-fresh');
    expect(fastB.revalidated).toBe(false);

    // 3. Slow refresh exceeds softTimeoutMs -> returns stale, calls waitUntil, finishes in background
    await shield.softPurge('st');
    let releaseSlow!: (v: string) => void;
    const waitUntilPromises: Array<Promise<unknown>> = [];
    const slowRes = await shield.getOrSetWithMeta(
      'st',
      () => new Promise<string>((r) => { releaseSlow = r; }),
      {
        ttlMs: 1_000,
        staleTtlMs: 5_000,
        softTimeoutMs: 20,
        waitUntil: (p) => waitUntilPromises.push(p),
      },
    );
    expect(slowRes.status).toBe('stale');
    expect(slowRes.value).toBe('v3-fresh');
    expect(slowRes.revalidated).toBe(true);
    expect(waitUntilPromises).toHaveLength(1);
    releaseSlow('v4-after-timeout');
    await Promise.all(waitUntilPromises);
    expect(cache.get('st')?.value).toBe('v4-after-timeout');

    // 4. Failing refresh within softTimeoutMs falls back to stale and calls onBackgroundError
    await shield.softPurge('st');
    const onBgErr = vi.fn();
    const failRes = await shield.getOrSetWithMeta(
      'st',
      async () => {
        await delay(5);
        throw new Error('upstream 503');
      },
      { ttlMs: 1_000, staleTtlMs: 5_000, softTimeoutMs: 200, onBackgroundError: onBgErr },
    );
    await flushAsyncWork();
    expect(failRes.status).toBe('stale');
    expect(failRes.value).toBe('v4-after-timeout');
    expect(onBgErr).toHaveBeenCalledTimes(1);

    // 5. Caller signal aborting during softTimeoutMs rejects only that caller
    await shield.softPurge('st');
    let releaseAbortTest!: (v: string) => void;
    let loaderAborted = false;
    const ac = new AbortController();
    const callerPending = shield.getOrSetWithMeta(
      'st',
      (sig) => {
        sig.addEventListener('abort', () => { loaderAborted = true; });
        return new Promise<string>((r) => { releaseAbortTest = r; });
      },
      { ttlMs: 1_000, staleTtlMs: 5_000, softTimeoutMs: 500, signal: ac.signal },
    );
    await flushAsyncWork();
    ac.abort(new Error('client aborted during soft wait'));
    await expect(callerPending).rejects.toThrow('client aborted during soft wait');
    expect(loaderAborted).toBe(false);
    releaseAbortTest('v5-completed');
    await flushAsyncWork();
    expect(cache.get('st')?.value).toBe('v5-completed');
  });

  it.each(['softPurge', 'shouldCache', 'dynamic ttlMs', 'cache write failure'] as const)(
    'reports an uncached soft-timeout refresh as a miss when %s prevents storage',
    async (reason) => {
      const cache = new MemoryCacheAdapter<string>();
      const shield = new StampedeShield(cache);
      await shield.getOrSet('k', async () => 'old', { ttlMs: 1_000, staleTtlMs: 60_000 });
      await shield.softPurge('k');
      shield.resetStats();
      const onCacheError = vi.fn();
      if (reason === 'cache write failure') {
        vi.spyOn(cache, 'set').mockImplementationOnce(() => { throw new Error('write failed'); });
      }
      const result = await shield.getOrSetWithMeta('k', async () => {
        if (reason === 'softPurge') await shield.softPurge('k');
        return 'new';
      }, {
        ttlMs: reason === 'dynamic ttlMs' ? () => 0 : 1_000,
        staleTtlMs: 60_000,
        softTimeoutMs: 2_000,
        shouldCache: () => reason !== 'shouldCache',
        onCacheError,
      });
      expect(result).toEqual({
        value: 'new', status: 'miss', revalidated: true, shared: false,
        coalescedCount: 0, cacheError: reason === 'cache write failure',
      });
      expect(shield.getStats()).toMatchObject({ freshHits: 0, staleHits: 0, misses: 1, hitRatio: 0 });
      expect(cache.get('k')?.value).toBe('old');
      expect(onCacheError).toHaveBeenCalledTimes(reason === 'cache write failure' ? 1 : 0);
    },
  );

  it('counts each waiting caller as a miss for a shared uncached soft-timeout refresh', async () => {
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache);
    await shield.getOrSet('k', async () => 'old', { ttlMs: 1_000, staleTtlMs: 60_000 });
    await shield.softPurge('k');
    shield.resetStats();
    let release!: (value: string) => void;
    const gate = new Promise<string>((resolve) => { release = resolve; });
    const loader = vi.fn(() => gate);
    const options = { ttlMs: 1_000, staleTtlMs: 60_000, softTimeoutMs: 2_000, shouldCache: () => false };
    const first = shield.getOrSetWithMeta('k', loader, options);
    const second = shield.getOrSetWithMeta('k', loader, options);
    release('new');
    const results = await Promise.all([first, second]);
    expect(loader).toHaveBeenCalledOnce();
    expect(results.map(({ status, value, revalidated }) => ({ status, value, revalidated }))).toEqual([
      { status: 'miss', value: 'new', revalidated: true },
      { status: 'miss', value: 'new', revalidated: false },
    ]);
    expect(shield.getStats()).toMatchObject({ freshHits: 0, staleHits: 0, misses: 2, hitRatio: 0 });
    expect(cache.get('k')?.value).toBe('old');
  });

  it('regression #30: softPurge awaiting cache.get() never overwrites a newer fresh write', async () => {
    const backing = new MemoryCacheAdapter<string>();
    let releaseStaleGet!: () => void;
    const staleGetGate = new Promise<void>((r) => { releaseStaleGet = r; });
    let delayFirstGet = true;

    const adapter = {
      async get(key: string) {
        const snapshot = backing.get(key);
        if (delayFirstGet) {
          delayFirstGet = false;
          await staleGetGate;
        }
        return snapshot;
      },
      set(key: string, env: { value: string; deltaMs: number; expiry: number; staleExpiry: number }, pxMs: number) {
        backing.set(key, env, pxMs);
      },
      delete(key: string) {
        backing.delete(key);
      },
    };
    const shield = new StampedeShield(adapter);

    // Seed old v1
    backing.set('race', {
      value: 'v1-old',
      deltaMs: 1,
      expiry: Date.now() + 5_000,
      staleExpiry: Date.now() + 10_000,
    }, 10_000);

    // 1. Start softPurge with NO active load in flight; it reads old v1 and pauses
    const purgePromise = shield.softPurge('race');
    await flushAsyncWork();

    // 2. While softPurge is paused, simulate eviction + a newer fresh write of v2
    backing.delete('race');
    await shield.getOrSet('race', async () => 'v2-fresh', {
      ttlMs: 5_000,
      staleTtlMs: 10_000,
    });
    expect(backing.get('race')?.value).toBe('v2-fresh');

    // 3. Resume softPurge holding old v1 -> must NOT overwrite fresh v2!
    releaseStaleGet();
    await purgePromise;
    expect(backing.get('race')?.value).toBe('v2-fresh');
    expect(backing.get('race')?.expiry).toBeGreaterThan(Date.now());
  });

  it('supports SIEVE eviction policy (NSDI 2024) with second-chance, byte budget, delete/clear, and validation', () => {
    expect(
      () => new MemoryCacheAdapter({ evictionPolicy: 'invalid' as 'lru' }),
    ).toThrow(RangeError);

    const cache = new MemoryCacheAdapter<string>({ maxEntries: 3, evictionPolicy: 'sieve' });
    expect(cache.evictionPolicy).toBe('sieve');
    const mkEnv = (v: string) => ({
      value: v,
      deltaMs: 1,
      expiry: Date.now() + 60_000,
      staleExpiry: Date.now() + 60_000,
    });

    // Tail = a, mid = b, head = c
    cache.set('a', mkEnv('va'), 60_000);
    cache.set('b', mkEnv('vb'), 60_000);
    cache.set('c', mkEnv('vc'), 60_000);
    // Mark a and c visited; b stays unvisited -> inserting d evicts b (second-chance skips a)
    expect(cache.get('a')?.value).toBe('va');
    expect(cache.get('a')?.value).toBe('va');
    expect(cache.get('c')?.value).toBe('vc');
    cache.set('d', mkEnv('vd'), 60_000);

    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')?.value).toBe('va');
    expect(cache.get('c')?.value).toBe('vc');
    expect(cache.get('d')?.value).toBe('vd');

    // All visited -> hand wraps around and clears bits until evicting an entry
    cache.set('e', mkEnv('ve'), 60_000);
    expect(cache.size).toBe(3);

    // Explicit delete of head/tail/hand and clear()
    cache.delete('e');
    cache.delete('a');
    cache.delete('c');
    cache.delete('d');
    expect(cache.size).toBe(0);

    cache.set('solo', mkEnv('1'), 60_000);
    cache.delete('solo');
    expect(cache.size).toBe(0);

    cache.set('x', mkEnv('1'), 60_000);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.byteSize).toBe(0);

    // Byte-bounded SIEVE evicts cleanly within maxBytes
    const byteCache = new MemoryCacheAdapter<string>({ maxEntries: 10, maxBytes: 12, evictionPolicy: 'sieve' });
    byteCache.set('a', mkEnv('12345'), 60_000); // 6B
    byteCache.set('b', mkEnv('12345'), 60_000); // 6B
    byteCache.get('a');
    byteCache.set('c', mkEnv('1234'), 60_000); // 5B -> evicts unvisited b
    expect(byteCache.get('b')).toBeUndefined();
    expect(byteCache.get('a')?.value).toBe('12345');
    expect(byteCache.get('c')?.value).toBe('1234');
    expect(byteCache.byteSize).toBe(11);
  });

  it('supports S3-FIFO eviction policy (SOSP 2023) with Small/Main/Ghost queues, promotion, byte budget, and clear/delete', () => {
    const cache = new MemoryCacheAdapter<string>({ maxEntries: 10, evictionPolicy: 's3-fifo' });
    expect(cache.evictionPolicy).toBe('s3-fifo');
    const mkEnv = (v: string) => ({
      value: v,
      deltaMs: 1,
      expiry: Date.now() + 60_000,
      staleExpiry: Date.now() + 60_000,
    });

    // Small cap = 1 (10% of 10). First insert goes into Small; hit bumps 2-bit freq (capped at 3).
    cache.set('hot', mkEnv('vh'), 60_000);
    expect(cache.get('hot')?.value).toBe('vh');
    expect(cache.get('hot')?.value).toBe('vh');
    expect(cache.get('hot')?.value).toBe('vh');
    expect(cache.get('hot')?.value).toBe('vh');

    // Fill cache to capacity (10): cold items cycle through Small -> Ghost, hot promotes into Main.
    for (let i = 0; i < 12; i += 1) {
      cache.set(`c${i}`, mkEnv(`v${i}`), 60_000);
    }
    expect(cache.size).toBe(10);
    expect(cache.get('hot')?.value).toBe('vh');

    // Re-inserting an evicted ghost key admits it directly to Main queue.
    cache.set('c0', mkEnv('ghost-reborn'), 60_000);
    expect(cache.get('c0')?.value).toBe('ghost-reborn');
    expect(cache.size).toBe(10);

    // Byte-bounded S3-FIFO keeps byteSize <= maxBytes and promotes/evicts safely.
    const byteCache = new MemoryCacheAdapter<string>({ maxEntries: 20, maxBytes: 18, evictionPolicy: 's3-fifo' });
    byteCache.set('a', mkEnv('12345'), 60_000); // 6B
    byteCache.get('a');
    byteCache.set('b', mkEnv('12345'), 60_000); // 6B
    byteCache.set('c', mkEnv('12345'), 60_000); // 6B
    byteCache.set('d', mkEnv('12345'), 60_000); // 6B -> evicts unvisited cold entry
    expect(byteCache.byteSize).toBeLessThanOrEqual(18);
    expect(byteCache.get('a')?.value).toBe('12345');

    // Main-queue second chance & delete/clear cleanup
    const small = new MemoryCacheAdapter<string>({ maxEntries: 2, evictionPolicy: 's3-fifo' });
    small.set('m1', mkEnv('1'), 60_000);
    small.get('m1');
    small.set('m2', mkEnv('2'), 60_000);
    small.get('m2');
    small.set('m3', mkEnv('3'), 60_000);
    expect(small.size).toBe(2);
    small.delete('m1');
    small.delete('m2');
    small.delete('m3');
    expect(small.size).toBe(0);
    small.set('x', mkEnv('1'), 60_000);
    small.clear();
    expect(small.size).toBe(0);
    expect(small.byteSize).toBe(0);
  });

  it('handles sync cache.get() throws, pre-aborted sync errors, XFetch triggers, and clone on sync fast path', async () => {
    const syncThrowAdapter = {
      get() {
        throw new Error('sync get failure');
      },
      set() {},
      delete() {},
    };
    const strict = new StampedeShield<string>(syncThrowAdapter);
    await expect(strict.getOrSet('k', async () => 'x')).rejects.toThrow('sync get failure');
    await expect(strict.getOrSetWithMeta('k', async () => 'x')).rejects.toThrow('sync get failure');

    const onCacheError = vi.fn();
    expect(await strict.getOrSet('k', async () => 'recovered', { onCacheError })).toBe('recovered');
    expect(await strict.getOrSetWithMeta('k', async () => 'recovered-meta', { onCacheError })).toMatchObject({
      value: 'recovered-meta',
      status: 'miss',
      cacheError: true,
    });
    expect(onCacheError).toHaveBeenCalledWith(expect.any(Error), 'get', 'k');

    const ac = new AbortController();
    const abortingAdapter = {
      get() {
        ac.abort(new Error('aborted during get'));
        throw new Error('sync err');
      },
      set() {},
      delete() {},
    };
    const sAbort = new StampedeShield<string>(abortingAdapter);
    await expect(sAbort.getOrSet('k', async () => 'x', { signal: ac.signal, onCacheError })).rejects.toThrow(
      'aborted during get',
    );

    const cache = new MemoryCacheAdapter<{ count: number }>();
    const shield = new StampedeShield(cache);
    const first = await shield.getOrSet('obj', async () => ({ count: 1 }), { ttlMs: 1_000, staleTtlMs: 5_000, clone: true });
    first.count = 999;
    const second = await shield.getOrSet('obj', async () => ({ count: 2 }), { ttlMs: 1_000, staleTtlMs: 5_000, clone: true });
    expect(second.count).toBe(1);

    vi.spyOn(Math, 'random').mockReturnValue(Number.EPSILON);
    let refreshes = 0;
    const loader = async () => {
      refreshes += 1;
      return { count: 42 };
    };
    const metaHit = await shield.getOrSetWithMeta('obj', loader, { ttlMs: 1_000, staleTtlMs: 5_000, beta: 1_000, clone: true });
    expect(metaHit.status).toBe('fresh');
    expect(metaHit.revalidated).toBe(true);
    await flushAsyncWork();
    expect(refreshes).toBe(1);
    expect(cache.get('obj')?.value).toEqual({ count: 42 });

    vi.spyOn(Math, 'random').mockReturnValue(1);
    const noRef = await shield.getOrSetWithMeta('obj', loader, { ttlMs: 1_000, staleTtlMs: 5_000, clone: true });
    expect(noRef.revalidated).toBe(false);
    vi.spyOn(Math, 'random').mockReturnValue(Number.EPSILON);
    const yesRef = await shield.getOrSetWithMeta('obj', loader, { ttlMs: 1_000, staleTtlMs: 5_000, beta: 1_000, clone: true });
    expect(yesRef.revalidated).toBe(true);
    await flushAsyncWork();

    const preAborted = new AbortController();
    preAborted.abort(new Error('pre-cancelled'));
    await expect(shield.getOrSet('obj', loader, { signal: preAborted.signal })).rejects.toThrow('pre-cancelled');
    await expect(shield.getOrSetWithMeta('obj', loader, { signal: preAborted.signal })).rejects.toThrow('pre-cancelled');
    await expect(shield.getOrSet('obj', loader, { ttlMs: 'bad' as unknown as number })).rejects.toThrow(TypeError);
    await expect(shield.getOrSetWithMeta('obj', loader, { staleTtlMs: -1 })).rejects.toThrow(RangeError);
    await expect(shield.getOrSet('obj', loader, { softTimeoutMs: -1 })).rejects.toThrow(RangeError);
    await expect(shield.getOrSet('obj', loader, { timeoutMs: -1 })).rejects.toThrow(RangeError);
    await expect(shield.getOrSet('obj', loader, { maxFlightWindowMs: -1 })).rejects.toThrow(RangeError);
    await expect(shield.getOrSet('obj', loader, { beta: -1 })).rejects.toThrow(RangeError);
    await expect(shield.getOrSet('obj', loader, { ttlMs: Number.MAX_VALUE, staleTtlMs: Number.MAX_VALUE })).rejects.toThrow(RangeError);
    await expect(shield.getOrSet('obj', loader, { ttlMs: -1 })).rejects.toThrow(RangeError);

    // Date, RegExp, Error, hostile getter, non-plain Object.create(null), Array in estimateValueBytes
    const hostile: Record<string, unknown> = Object.create(null);
    hostile.ok = 'yes';
    Object.defineProperty(hostile, 'bad', { enumerable: true, get() { throw new Error('boom'); } });
    const bytesCache = new MemoryCacheAdapter<unknown>({ maxEntries: 20 });
    const env = (value: unknown) => ({ value, deltaMs: 1, expiry: Date.now() + 5_000, staleExpiry: Date.now() + 5_000 });
    bytesCache.set('arr', env([1, 'two', { nested: true }, null]), 5_000);
    bytesCache.set('hostile', env(hostile), 5_000);
    bytesCache.set('shadow', env({ constructor: Object, data: 'hello' }), 5_000);
    bytesCache.set('errCause', env(new Error('caused', { cause: 'root' })), 5_000);
    const noStackErr = new Error('no-stack');
    delete noStackErr.stack;
    bytesCache.set('errNoStack', env(noStackErr), 5_000);
    expect(bytesCache.byteSize).toBeGreaterThan(20);
  });

  it('covers pure-JS UTF-8 fallback (no Buffer), expired get(), sync/async edge branches, softPurge mid-dynamic-ttl, and softTimeout abort edges', async () => {
    // 1. Simulate Worker/browser environment without globalThis.Buffer so >=64 char strings hit pure-JS UTF-8 loop
    const savedBuffer = globalThis.Buffer;
    vi.resetModules();
    (globalThis as { Buffer?: unknown }).Buffer = undefined;
    try {
      const edgeShieldMod = await import('../../src/shield.js');
      const edgeCache = new edgeShieldMod.MemoryCacheAdapter<string>({ maxEntries: 10 });
      const longStr = 'a'.repeat(64) + 'é中😀\ud800x';
      edgeCache.set('edge-key', {
        value: longStr,
        deltaMs: 1,
        expiry: Date.now() + 5_000,
        staleExpiry: Date.now() + 5_000,
      }, 5_000);
      expect(edgeCache.byteSize).toBe(8 + 64 + 2 + 3 + 4 + 3 + 1);
      edgeCache.set('edge-tail', {
        value: 'a'.repeat(64) + '\ud800',
        deltaMs: 1,
        expiry: Date.now() + 5_000,
        staleExpiry: Date.now() + 5_000,
      }, 5_000);
    } finally {
      (globalThis as { Buffer?: unknown }).Buffer = savedBuffer;
    }

    // 2. MemoryCacheAdapter.get() on expired entry + set(absent, env, 0)
    const mem = new MemoryCacheAdapter<string>(10);
    mem.set('absent', { value: 'x', deltaMs: 1, expiry: Date.now() + 100, staleExpiry: Date.now() + 100 }, 0);
    expect(mem.size).toBe(0);
    mem.set('exp-direct', { value: 'x', deltaMs: 1, expiry: Date.now() + 15, staleExpiry: Date.now() + 15 }, 15);
    await delay(30);
    expect(mem.get('exp-direct')).toBeUndefined();

    // 3. getOrSetWithMeta option validation + caller AbortSignal with undefined reason
    const shield = new StampedeShield(mem);
    await expect(shield.getOrSetWithMeta('k', async () => 'v', { ttlMs: -1 })).rejects.toThrow(RangeError);
    const noReasonSignal = {
      aborted: true,
      reason: undefined,
      addEventListener() {},
      removeEventListener() {},
    } as unknown as AbortSignal;
    await expect(shield.getOrSet('k', async () => 'v', { signal: noReasonSignal })).rejects.toMatchObject({
      name: 'AbortError',
    });

    // 4. Async cache.get() fresh hit with beta === 0, beta > 0 XFetch trigger, and cache.set() throwing without onCacheError
    const asyncBacking = new MemoryCacheAdapter<string>();
    const asyncAdapter = {
      async get(key: string) {
        return asyncBacking.get(key);
      },
      async set(key: string, env: { value: string; deltaMs: number; expiry: number; staleExpiry: number }, pxMs: number) {
        if (key === 'throw-set') throw new Error('set failed');
        asyncBacking.set(key, env, pxMs);
      },
      async delete(key: string) {
        asyncBacking.delete(key);
      },
    };
    const asyncShield = new StampedeShield(asyncAdapter);
    await asyncShield.getOrSet('af', async () => 'v1', { ttlMs: 1_000, staleTtlMs: 5_000 });
    expect((await asyncShield.getOrSetWithMeta('af', async () => 'v2', { ttlMs: 1_000, beta: 0 })).revalidated).toBe(false);
    vi.spyOn(Math, 'random').mockReturnValue(1);
    expect((await asyncShield.getOrSetWithMeta('af', async () => 'v2', { ttlMs: 1_000, beta: 1 })).revalidated).toBe(false);
    vi.spyOn(Math, 'random').mockReturnValue(Number.EPSILON);
    expect((await asyncShield.getOrSetWithMeta('af', async () => 'v2', { ttlMs: 1_000, beta: 1_000 })).revalidated).toBe(true);
    await flushAsyncWork();
    await expect(asyncShield.getOrSet('throw-set', async () => 'boom', { ttlMs: 1_000 })).rejects.toThrow('set failed');

    // 5. softPurge invoked inside dynamic ttlMs callback skips cache.set() (second epoch guard)
    const dynShield = new StampedeShield(mem);
    await dynShield.getOrSet('dyn-race', async () => 'v', {
      ttlMs: () => {
        void dynShield.softPurge('dyn-race');
        return 5_000;
      },
      staleTtlMs: 5_000,
    });
    expect(mem.get('dyn-race')).toBeUndefined();

    // 6. softTimeoutMs: custom signal aborting during addEventListener + late post-settlement abort listener
    await mem.set('st-edge', {
      value: 'old',
      deltaMs: 1,
      expiry: 0,
      staleExpiry: Date.now() + 5_000,
    }, 5_000);
    const syncAbortSignal = {
      aborted: false,
      reason: new Error('sync soft abort'),
      addEventListener() {
        syncAbortSignal.aborted = true;
      },
      removeEventListener() {},
    };
    await expect(
      shield.getOrSet('st-edge', () => new Promise<string>(() => {}), {
        ttlMs: 1_000,
        staleTtlMs: 5_000,
        softTimeoutMs: 100,
        signal: syncAbortSignal as unknown as AbortSignal,
      }),
    ).rejects.toThrow('sync soft abort');

    let capturedSoftAbort: (() => void) | undefined;
    const lateSoftSignal = {
      aborted: false,
      reason: new Error('late soft'),
      addEventListener(_ev: string, fn: () => void) {
        capturedSoftAbort = fn;
      },
      removeEventListener() {},
    } as unknown as AbortSignal;
    const s3 = new StampedeShield(new MemoryCacheAdapter<string>());
    await s3.getOrSet('st-late', async () => 'v1', { ttlMs: 1_000, staleTtlMs: 5_000 });
    await s3.softPurge('st-late');
    const fastOutcome = await s3.getOrSetWithMeta('st-late', async () => 'v2', {
      ttlMs: 1_000,
      staleTtlMs: 5_000,
      softTimeoutMs: 100,
      signal: lateSoftSignal,
    });
    expect(fastOutcome.value).toBe('v2');
    expect(() => capturedSoftAbort?.()).not.toThrow();

    // 7. Envelope returned with staleExpiry <= Date.now() falls through to cold miss
    mem.set('hard-exp', {
      value: 'expired',
      deltaMs: 1,
      expiry: 0,
      staleExpiry: Date.now() - 10,
    }, 5_000);
    expect(await shield.getOrSetWithMeta('hard-exp', async () => 'reloaded', { ttlMs: 1_000 })).toMatchObject({
      value: 'reloaded',
      status: 'miss',
    });

    // 8. S3-FIFO byte-budget small eviction, ghost eviction, direct main eviction, and small-drain -> main eviction
    const mkEnv = (value: string) => ({
      value,
      deltaMs: 1,
      expiry: Date.now() + 10_000,
      staleExpiry: Date.now() + 10_000,
    });

    // 8a. Small byte-budget overflow (s3SmallBytes > s3SmallMaxBytes while s3Small.size <= s3SmallMaxEntries)
    const s3SmallBytes = new MemoryCacheAdapter<string>({
      maxEntries: 50,
      maxBytes: 50,
      sizeOf: () => 20,
      evictionPolicy: 's3-fifo',
    });
    s3SmallBytes.set('sb1', mkEnv('v'), 10_000);
    s3SmallBytes.set('sb2', mkEnv('v'), 10_000);
    s3SmallBytes.set('sb3', mkEnv('v'), 10_000);
    expect(s3SmallBytes.byteSize).toBeLessThanOrEqual(50);

    // 8b. Ghost cap overflow (>= 16 cold evictions)
    const s3Ghost = new MemoryCacheAdapter<string>({
      maxEntries: 20,
      maxBytes: 250,
      sizeOf: () => 10,
      evictionPolicy: 's3-fifo',
    });
    for (let i = 0; i < 45; i += 1) {
      s3Ghost.set(`g-${i}`, mkEnv('v'), 10_000);
    }
    expect(s3Ghost.size).toBeLessThanOrEqual(20);

    // 8c. Evict from S3-Main with s3Small empty (s3Small.size === 0 branch) & with non-over-limit small (smallOver false branch)
    const s3MainBranch = new MemoryCacheAdapter<string>({
      maxEntries: 10,
      maxBytes: 40,
      sizeOf: (v) => v.length,
      evictionPolicy: 's3-fifo',
    });
    // s3SmallMaxBytes = 4 -> second 25B write overflows 40B and evicts g1 to ghost; third evicts g2 to ghost
    s3MainBranch.set('g1', mkEnv('1'.repeat(25)), 10_000);
    s3MainBranch.set('g2', mkEnv('2'.repeat(25)), 10_000);
    s3MainBranch.set('g3', mkEnv('3'.repeat(25)), 10_000);
    s3MainBranch.delete('g3'); // s3Small is now empty; g1 & g2 are in s3Ghost
    s3MainBranch.set('g1', mkEnv('1'.repeat(25)), 10_000); // straight to s3Main (25B)
    s3MainBranch.set('g2', mkEnv('2'.repeat(25)), 10_000); // s3Small.size === 0, byte overflow -> evictS3Main()!
    expect(s3MainBranch.byteSize).toBeLessThanOrEqual(40);

    // Dedicated test for smallOver === false (s3Small has 1 tiny unvisited item <= s3SmallMaxBytes, ghost inserts overflow Main)
    const s3SmallSafe = new MemoryCacheAdapter<string>({
      maxEntries: 10,
      maxBytes: 40,
      sizeOf: (v) => v.length,
      evictionPolicy: 's3-fifo',
    });
    s3SmallSafe.set('gg1', mkEnv('x'.repeat(25)), 10_000);
    s3SmallSafe.set('gg2', mkEnv('y'.repeat(25)), 10_000); // evicts gg1 -> ghost
    s3SmallSafe.set('gg3', mkEnv('z'.repeat(25)), 10_000); // evicts gg2 -> ghost; s3Small has gg3 (25B)
    s3SmallSafe.set('tiny', mkEnv('t'.repeat(4)), 10_000); // 29B <= 40B, s3Small.size = 2 > 1 -> evicts gg3 -> s3Small has tiny (4B <= 4B)
    s3SmallSafe.set('gg1', mkEnv('1'.repeat(25)), 10_000); // straight to s3Main (29B total)
    s3SmallSafe.set('gg2', mkEnv('2'.repeat(25)), 10_000); // total 54B > 40B, smallOver=false, s3Main.size>0 -> evictS3Main()!
    expect(s3SmallSafe.byteSize).toBeLessThanOrEqual(40);

    // Dedicated test for evictS3Small draining all visited items from Small -> falling through to evictS3Main() (line 842)
    const s3DrainAll = new MemoryCacheAdapter<string>({
      maxEntries: 10,
      maxBytes: 40,
      sizeOf: (v) => v.length,
      evictionPolicy: 's3-fifo',
    });
    s3DrainAll.set('gh', mkEnv('g'.repeat(25)), 10_000);
    s3DrainAll.set('vis', mkEnv('v'.repeat(25)), 10_000); // 50B > 40B -> evicts gh -> ghost, vis stays in s3Small
    s3DrainAll.get('vis'); // vis.freq = 1
    s3DrainAll.set('gh', mkEnv('m'.repeat(25)), 10_000); // gh -> s3Main (25B), total 50B > 40B, smallOver=true (25B > 4B), vis promoted -> s3Small empties -> L842 evictS3Main()!
    expect(s3DrainAll.byteSize).toBeLessThanOrEqual(40);

    // 8d. Promote visited entries from Small -> Main and exercise freq > 0 demotion inside evictS3Main()
    const s3Promo = new MemoryCacheAdapter<string>({ maxEntries: 4, evictionPolicy: 's3-fifo' });
    for (let i = 0; i < 8; i += 1) {
      s3Promo.set(`k${i}`, mkEnv('v'), 10_000);
      s3Promo.get(`k${i}`);
      if (i > 0) s3Promo.get(`k${i - 1}`);
    }
    expect(s3Promo.size).toBeLessThanOrEqual(4);

    // 9. SIEVE unlinkSieve(sieveHead) when sieveHand === sieveHead (single-item and multi-item)
    const sieveOne = new MemoryCacheAdapter<string>({ maxEntries: 2, evictionPolicy: 'sieve' });
    sieveOne.set('only', mkEnv('v'), 10_000);
    sieveOne.delete('only'); // sieveHand === entry && entry.prev === null && sieveTail === entry

    const sieveWrap = new MemoryCacheAdapter<string>({ maxEntries: 2, evictionPolicy: 'sieve' });
    sieveWrap.set('sa', mkEnv('v'), 10_000);
    sieveWrap.set('sb', mkEnv('v'), 10_000);
    sieveWrap.get('sa');
    sieveWrap.set('sc', mkEnv('v'), 10_000); // evicts unvisited sb, sets sieveHand = nextHand (sc === sieveHead!)
    sieveWrap.delete('sc'); // sieveHand === entry && entry.prev === null && sieveTail !== entry!
    expect(sieveWrap.size).toBe(1);
  });
});
