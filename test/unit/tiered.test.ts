import { describe, expect, it, vi } from 'vitest';
import {
  MemoryCacheAdapter,
  TieredCacheAdapter,
  type CacheAdapter,
  type CacheOperation,
  type ShieldEnvelope,
} from '../../src/index.js';

function makeEnvelope<T>(value: T, ttlMs = 1_000, staleTtlMs = 2_000): ShieldEnvelope<T> {
  const expiry = Date.now() + ttlMs;
  return {
    value,
    deltaMs: 5,
    expiry,
    staleExpiry: expiry + staleTtlMs,
  };
}

describe('TieredCacheAdapter', () => {
  it('validates l1TtlCapMs and pxMs', async () => {
    const l1 = new MemoryCacheAdapter<string>();
    const l2 = new MemoryCacheAdapter<string>();
    expect(() => new TieredCacheAdapter({ l1, l2, l1TtlCapMs: -1 })).toThrow(RangeError);
    expect(() => new TieredCacheAdapter({ l1, l2, l1TtlCapMs: Number.NaN })).toThrow(RangeError);

    const tiered = new TieredCacheAdapter({ l1, l2 });
    await expect(tiered.set('k', makeEnvelope('v'), -1)).rejects.toThrow(RangeError);
  });

  it('serves L1 hits without touching L2 and backfills L1 from L2 capped by l1TtlCapMs', async () => {
    const l1 = new MemoryCacheAdapter<string>();
    const l2Backing = new MemoryCacheAdapter<string>();
    const l2Get = vi.fn((key: string) => l2Backing.get(key));
    const l2Set = vi.fn((key: string, env: ShieldEnvelope<string>, pxMs: number) => l2Backing.set(key, env, pxMs));
    const l2Delete = vi.fn((key: string) => l2Backing.delete(key));
    const l2: CacheAdapter<string> = { get: l2Get, set: l2Set, delete: l2Delete };

    const l1SetSpy = vi.spyOn(l1, 'set');
    const tiered = new TieredCacheAdapter({ l1, l2, l1TtlCapMs: 500 });
    expect(tiered.l1TtlCapMs).toBe(500);

    // Seed L2 directly (simulating another pod)
    const env = makeEnvelope('from-l2', 1_000, 4_000);
    l2Backing.set('hot', env, 5_000);

    // L1 miss -> reads L2 -> backfills L1 capped at 500ms
    expect(await tiered.get('hot')).toEqual(env);
    expect(l2Get).toHaveBeenCalledTimes(1);
    expect(l1SetSpy).toHaveBeenCalledWith('hot', env, 500);

    // Subsequent read hits L1 directly -> zero extra L2 calls
    expect(await tiered.get('hot')).toEqual(env);
    expect(l2Get).toHaveBeenCalledTimes(1);

    // Set writes capped L1 + full L2
    const env2 = makeEnvelope('written', 2_000, 3_000);
    await tiered.set('w', env2, 5_000);
    expect(l1SetSpy).toHaveBeenCalledWith('w', env2, 500);
    expect(l2Set).toHaveBeenCalledWith('w', env2, 5_000);

    // pxMs === 0 deletes from both tiers
    await tiered.set('w', env2, 0);
    expect(l1.get('w')).toBeUndefined();
    expect(l2Backing.get('w')).toBeUndefined();

    // Missing key returns undefined
    expect(await tiered.get('missing')).toBeUndefined();

    // Delete clears both tiers
    await tiered.delete('hot');
    expect(l1.get('hot')).toBeUndefined();
    expect(l2Backing.get('hot')).toBeUndefined();
    expect(l2Delete).toHaveBeenCalledWith('hot');
  });

  it('does not extend expired L2 entries during backfill and respects l1TtlCapMs: 0', async () => {
    const l1 = new MemoryCacheAdapter<string>();
    const l2 = new MemoryCacheAdapter<string>();
    const l1Set = vi.spyOn(l1, 'set');

    const tiered = new TieredCacheAdapter({ l1, l2 });
    const alreadyExpired: ShieldEnvelope<string> = {
      value: 'old',
      deltaMs: 1,
      expiry: 0,
      staleExpiry: Date.now() - 50,
    };
    l2.set('exp', alreadyExpired, 5_000);
    expect(await tiered.get('exp')).toEqual(alreadyExpired);
    expect(l1Set).not.toHaveBeenCalled();

    const l1Disabled = new TieredCacheAdapter({ l1, l2, l1TtlCapMs: 0 });
    const freshEnv = makeEnvelope('fresh', 1_000, 2_000);
    await l1Disabled.set('no-l1', freshEnv, 3_000);
    expect(l1Set).not.toHaveBeenCalled();
    expect(l2.get('no-l1')).toEqual(freshEnv);
    expect(await l1Disabled.get('no-l1')).toEqual(freshEnv);
    expect(l1Set).not.toHaveBeenCalled();
  });

  it('rethrows L2 errors without onL2Error and fails open to L1 when onL2Error is provided', async () => {
    const l1 = new MemoryCacheAdapter<string>();
    const failingL2: CacheAdapter<string> = {
      async get() {
        throw new Error('redis get down');
      },
      async set() {
        throw new Error('redis set down');
      },
      async delete() {
        throw new Error('redis del down');
      },
    };

    const strict = new TieredCacheAdapter({ l1, l2: failingL2 });
    await expect(strict.get('k')).rejects.toThrow('redis get down');
    await expect(strict.set('k', makeEnvelope('v'), 1_000)).rejects.toThrow('redis set down');
    await expect(strict.delete('k')).rejects.toThrow('redis del down');

    const onL2Error = vi.fn((_err: unknown, _op: CacheOperation, _key: string) => {
      throw new Error('logger threw too');
    });
    const resilient = new TieredCacheAdapter({ l1, l2: failingL2, onL2Error });

    expect(await resilient.get('k')).toBeUndefined();
    await resilient.set('k', makeEnvelope('l1-kept'), 1_000);
    expect(l1.get('k')?.value).toBe('l1-kept');
    // L1 hit succeeds silently even while L2 is down
    expect((await resilient.get('k'))?.value).toBe('l1-kept');
    await resilient.delete('k');
    expect(l1.get('k')).toBeUndefined();

    expect(onL2Error).toHaveBeenCalledTimes(3);
    expect(onL2Error.mock.calls.map((c) => c[1])).toEqual(['get', 'set', 'delete']);
  });

  it('returns the L2 hit when the L1 backfill write throws', async () => {
    const l2 = new MemoryCacheAdapter<string>();
    const env = makeEnvelope('from-l2', 1_000, 5_000);
    l2.set('k', env, 5_000);

    const l1: CacheAdapter<string> = {
      get: () => undefined,
      set() {
        throw new RangeError('boom sizeOf');
      },
      delete() {},
    };
    await expect(new TieredCacheAdapter({ l1, l2 }).get('k')).resolves.toEqual(env);

    // A rejected async L1 write must fail open the same way.
    const asyncL1: CacheAdapter<string> = {
      get: async () => undefined,
      set: async () => {
        throw new RangeError('boom sizeOf');
      },
      delete: async () => {},
    };
    await expect(new TieredCacheAdapter({ l1: asyncL1, l2 }).get('k')).resolves.toEqual(env);
  });

  it('skips the L1 backfill when set() mutates the key during the L2 read', async () => {
    const l1 = new MemoryCacheAdapter<string>();
    const staleEnv = makeEnvelope('stale-v1', 1_000, 5_000);
    let resolveL2Get!: () => void;
    let l2Started!: () => void;
    const started = new Promise<void>((resolve) => {
      l2Started = resolve;
    });
    const l2: CacheAdapter<string> = {
      get: () => {
        l2Started();
        return new Promise((resolve) => {
          resolveL2Get = () => resolve(staleEnv);
        });
      },
      set: async () => {},
      delete: async () => {},
    };

    const tiered = new TieredCacheAdapter({ l1, l2 });
    const pendingRead = tiered.get('k');
    await started;

    const freshEnv = makeEnvelope('fresh-v2', 1_000, 5_000);
    await tiered.set('k', freshEnv, 5_000);
    resolveL2Get();

    await expect(pendingRead).resolves.toEqual(staleEnv);
    expect((await l1.get('k'))?.value).toBe('fresh-v2');
  });

  it('skips the L1 backfill when delete() runs during the L2 read', async () => {
    const l1 = new MemoryCacheAdapter<string>();
    let resolveL2Get!: () => void;
    let l2Started!: () => void;
    const started = new Promise<void>((resolve) => {
      l2Started = resolve;
    });
    const l2: CacheAdapter<string> = {
      get: () => {
        l2Started();
        return new Promise((resolve) => {
          resolveL2Get = () => resolve(makeEnvelope('resurrected', 1_000, 5_000));
        });
      },
      set: async () => {},
      delete: async () => {},
    };

    const tiered = new TieredCacheAdapter({ l1, l2 });
    const pendingRead = tiered.get('k');
    await started;
    await tiered.delete('k');
    resolveL2Get();
    await pendingRead;

    expect(await l1.get('k')).toBeUndefined();
  });

  it('backfills normally when no mutation races the L2 read', async () => {
    const l1 = new MemoryCacheAdapter<string>();
    const env = makeEnvelope('from-l2', 1_000, 5_000);
    const l2 = new MemoryCacheAdapter<string>();
    l2.set('k', env, 5_000);

    const tiered = new TieredCacheAdapter({ l1, l2 });
    await tiered.set('other', makeEnvelope('x'), 5_000);

    await expect(tiered.get('k')).resolves.toEqual(env);
    expect((await l1.get('k'))?.value).toBe('from-l2');
  });

  it('handles async L1 adapters and sync L1 throws on fast path', async () => {
    const env = makeEnvelope('async-l1', 5_000, 5_000);
    const l2 = new MemoryCacheAdapter<string>();
    l2.set('only-l2', env, 5_000);

    const asyncL1: CacheAdapter<string> = {
      async get(key) {
        return key === 'in-l1' ? env : undefined;
      },
      async set() {},
      async delete() {},
    };
    const tiered = new TieredCacheAdapter({ l1: asyncL1, l2 });
    expect(await tiered.get('in-l1')).toEqual(env);
    expect(await tiered.get('only-l2')).toEqual(env);

    const throwingL1: CacheAdapter<string> = {
      get() {
        throw new Error('sync l1 boom');
      },
      set() {},
      delete() {},
    };
    await expect(new TieredCacheAdapter({ l1: throwingL1, l2 }).get('k')).rejects.toThrow('sync l1 boom');
  });

  it('fails fast with optional L2 circuitBreaker and recovers via a single half-open probe', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const l1 = new MemoryCacheAdapter<string>();
      const l2 = new MemoryCacheAdapter<string>();
      expect(() => new TieredCacheAdapter({ l1, l2, circuitBreaker: { failureThreshold: 0 } })).toThrow(RangeError);
      expect(() => new TieredCacheAdapter({ l1, l2, circuitBreaker: { cooldownMs: -5 } })).toThrow(RangeError);

      let failL2 = true;
      let l2Calls = 0;
      let releaseProbe!: () => void;
      let blockProbe = false;
      const onL2Error = vi.fn();

      const flakyL2: CacheAdapter<string> = {
        async get(key) {
          l2Calls += 1;
          if (blockProbe) {
            await new Promise<void>((resolve) => { releaseProbe = resolve; });
          }
          if (failL2) {
            throw new Error(`redis down ${key}`);
          }
          return makeEnvelope('recovered', 5_000, 5_000);
        },
        async set() {
          if (failL2) throw new Error('redis set down');
        },
        async delete() {
          if (failL2) throw new Error('redis del down');
        },
      };

      const tiered = new TieredCacheAdapter({
        l1,
        l2: flakyL2,
        onL2Error,
        circuitBreaker: { failureThreshold: 2, cooldownMs: 1_000 },
      });

      expect(tiered.isL2CircuitOpen).toBe(false);
      await tiered.get('a');
      expect(tiered.isL2CircuitOpen).toBe(false);
      await tiered.get('b');
      expect(tiered.isL2CircuitOpen).toBe(true);
      expect(l2Calls).toBe(2);

      // While open, get/set/delete skip dead L2 immediately
      expect(await tiered.get('c')).toBeUndefined();
      await tiered.set('c', makeEnvelope('local'), 1_000);
      await tiered.delete('c');
      expect(l2Calls).toBe(2);
      expect(onL2Error).toHaveBeenCalledTimes(2);

      // After cooldown, only ONE half-open probe enters L2 while concurrent misses fail fast
      vi.setSystemTime(11_001);
      failL2 = false;
      blockProbe = true;
      const probe = tiered.get('probe');
      const skipped = await tiered.get('skipped');
      expect(skipped).toBeUndefined();
      expect(l2Calls).toBe(3);

      releaseProbe();
      expect((await probe)?.value).toBe('recovered');
      expect(tiered.isL2CircuitOpen).toBe(false);

      // Also verify set/delete succeed cleanly once closed
      await tiered.set('ok', makeEnvelope('v'), 1_000);
      await tiered.delete('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks multiple concurrent L2 reads in flight and multiple mutations during an L2 read', async () => {
    const l1 = new MemoryCacheAdapter<string>();
    const releaseReads: Array<() => void> = [];
    const l2: CacheAdapter<string> = {
      async get() {
        await new Promise<void>((resolve) => {
          releaseReads.push(resolve);
        });
        return makeEnvelope('from-l2', 5_000, 5_000);
      },
      set() {},
      delete() {},
    };

    const tiered = new TieredCacheAdapter({ l1, l2 });
    // Two concurrent L2 reads on the same key -> first settler leaves remaining > 0
    const r1 = tiered.get('dup');
    const r2 = tiered.get('dup');
    while (releaseReads.length > 0) releaseReads.shift()!();
    const [res1, res2] = await Promise.all([r1, r2]);
    expect(res1?.value).toBe('from-l2');
    expect(res2?.value).toBe('from-l2');

    // Multiple writes during an in-flight L2 read -> mutationEpochs increments past 1 and blocks stale backfill
    l1.clear();
    const inFlight = tiered.get('race');
    await tiered.set('race', makeEnvelope('w1'), 5_000);
    await tiered.set('race', makeEnvelope('w2'), 5_000);
    while (releaseReads.length > 0) releaseReads.shift()!();
    const winner = await inFlight;
    expect(winner?.value).toBe('from-l2');
    expect(l1.get('race')?.value).toBe('w2');
  });
});
