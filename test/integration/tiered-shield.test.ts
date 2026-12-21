import { describe, expect, it } from 'vitest';
import {
  createRedisAdapter,
  MemoryCacheAdapter,
  StampedeShield,
  TieredCacheAdapter,
} from '../../src/index.js';

function createMemoryRedis() {
  const store = new Map<string, string>();
  let getCount = 0;
  let down = false;
  return {
    get getCount() {
      return getCount;
    },
    setDown(value: boolean) {
      down = value;
    },
    client: {
      async get(key: string) {
        getCount += 1;
        if (down) throw new Error('ECONNRESET');
        return store.get(key) ?? null;
      },
      async set(key: string, value: string, _opts?: { PX?: number }) {
        if (down) throw new Error('ECONNRESET');
        store.set(key, value);
        return 'OK';
      },
      async del(key: string) {
        if (down) throw new Error('ECONNRESET');
        return store.delete(key) ? 1 : 0;
      },
    },
  };
}

describe('integration: StampedeShield + TieredCacheAdapter + maxBytes + softTimeoutMs', () => {
  it('eliminates Redis round-trips for hot keys, survives L2 restarts/outages, and soft-purges cleanly', async () => {
    const redis = createMemoryRedis();
    const l2 = createRedisAdapter<{ id: string; body: string }>(redis.client, { prefix: 't:' });
    const l1PodA = new MemoryCacheAdapter<{ id: string; body: string }>({ maxBytes: 2_048 });
    const l1PodB = new MemoryCacheAdapter<{ id: string; body: string }>({ maxBytes: 2_048 });
    const l2Errors: string[] = [];

    const shieldA = new StampedeShield(
      new TieredCacheAdapter({
        l1: l1PodA,
        l2,
        l1TtlCapMs: 10_000,
        onL2Error: (_err, op) => { l2Errors.push(op); },
      }),
    );
    const shieldB = new StampedeShield(
      new TieredCacheAdapter({
        l1: l1PodB,
        l2,
        l1TtlCapMs: 10_000,
        onL2Error: (_err, op) => { l2Errors.push(op); },
      }),
    );

    let dbLoads = 0;
    const loader = async () => {
      dbLoads += 1;
      return { id: 'p1', body: 'payload-' + dbLoads };
    };

    // Pod A cold miss populates L1 + L2
    const r1 = await shieldA.getOrSetWithMeta('item:1', loader, { ttlMs: 5_000, staleTtlMs: 10_000, beta: 0 });
    expect(r1.status).toBe('miss');
    expect(r1.value.body).toBe('payload-1');
    const readsAfterMiss = redis.getCount;

    // 20 hot reads on Pod A skip Redis completely
    for (let i = 0; i < 20; i += 1) {
      const hit = await shieldA.getOrSetWithMeta('item:1', loader, { ttlMs: 5_000, staleTtlMs: 10_000, beta: 0 });
      expect(hit.status).toBe('fresh');
    }
    expect(redis.getCount).toBe(readsAfterMiss);
    expect(dbLoads).toBe(1);

    // Pod B reads L2 once and backfills its own L1 (no DB load)
    const b1 = await shieldB.getOrSetWithMeta('item:1', loader, { ttlMs: 5_000, staleTtlMs: 10_000, beta: 0 });
    expect(b1.status).toBe('fresh');
    expect(b1.value.body).toBe('payload-1');
    expect(dbLoads).toBe(1);
    const readsAfterB = redis.getCount;

    // Even if Redis goes down, Pod A continues serving from L1 with zero errors
    redis.setDown(true);
    const duringOutage = await shieldA.getOrSetWithMeta('item:1', loader, { ttlMs: 5_000, staleTtlMs: 10_000, beta: 0 });
    expect(duringOutage.status).toBe('fresh');
    expect(redis.getCount).toBe(readsAfterB);
    expect(l2Errors).toEqual([]);

    // Redis recovers -> softPurge + softTimeoutMs refreshes promptly
    redis.setDown(false);
    await shieldA.softPurge('item:1');
    const refreshed = await shieldA.getOrSetWithMeta('item:1', loader, {
      ttlMs: 5_000,
      staleTtlMs: 10_000,
      softTimeoutMs: 200,
    });
    expect(refreshed.status).toBe('fresh');
    expect(refreshed.value.body).toBe('payload-2');
    expect(shieldA.getStats().hitRatio).toBeGreaterThan(0.9);
  });
});
