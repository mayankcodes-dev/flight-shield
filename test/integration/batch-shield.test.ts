import { describe, expect, it } from 'vitest';
import {
  BatchFlight,
  MemoryCacheAdapter,
  serializeKey,
  StampedeShield,
} from '../../src/index.js';

interface QueryKey {
  tenantId: string;
  userId: bigint;
  tags: Set<string>;
}

interface UserRecord {
  userId: bigint;
  tenantId: string;
  tags: string[];
}

describe('integration: StampedeShield + BatchFlight + serializeKey N+1 repository pipeline', () => {
  it('serves cached keys from StampedeShield and batches remaining uncached misses once per window', async () => {
    const cache = new MemoryCacheAdapter<UserRecord>(100);
    const shield = new StampedeShield<UserRecord>(cache);

    const dbBatches: Array<QueryKey[]> = [];
    const loader = new BatchFlight<QueryKey, UserRecord>(
      async (keys, signal) => {
        dbBatches.push([...keys]);
        await new Promise((r) => setTimeout(r, 5));
        if (signal.aborted) {
          throw signal.reason;
        }
        const results = new Map<QueryKey, UserRecord | Error>();
        for (const key of keys) {
          if (key.userId === 404n) {
            results.set({ ...key, tags: new Set(key.tags) }, new Error('User not found'));
          } else {
            results.set(
              { ...key, tags: new Set(key.tags) },
              {
                userId: key.userId,
                tenantId: key.tenantId,
                tags: [...key.tags].sort(),
              },
            );
          }
        }
        return results;
      },
      { maxBatchSize: 50, maxWindowMs: 10 },
    );

    const loadUser = (key: QueryKey) =>
      shield.getOrSet(
        `user:${serializeKey(key)}`,
        () => loader.load(key),
        { ttlMs: 30_000, staleTtlMs: 60_000, clone: true, beta: 0 },
      );

    // Prime user 1n into StampedeShield cache
    await expect(
      loadUser({ tenantId: 'acme', userId: 1n, tags: new Set(['admin']) }),
    ).resolves.toEqual({ userId: 1n, tenantId: 'acme', tags: ['admin'] });
    expect(dbBatches).toHaveLength(1);

    // Burst: duplicate user 1n (cache hit), concurrent duplicate user 2n (coalesced + batched once),
    // user 3n (batched in same DB round-trip), and user 404n (per-item error isolation).
    const burst = await Promise.allSettled([
      loadUser({ tenantId: 'acme', userId: 1n, tags: new Set(['admin']) }),
      loadUser({ tenantId: 'acme', userId: 2n, tags: new Set(['b', 'a']) }),
      loadUser({ tenantId: 'acme', userId: 2n, tags: new Set(['a', 'b']) }),
      loadUser({ tenantId: 'acme', userId: 3n, tags: new Set(['member']) }),
      loadUser({ tenantId: 'acme', userId: 404n, tags: new Set() }),
    ]);

    expect(dbBatches).toHaveLength(2);
    // Second DB query receives ONLY [2n, 3n, 404n] — 1n served from cache, duplicate 2n coalesced
    expect(dbBatches[1]!.map((k) => k.userId)).toEqual([2n, 3n, 404n]);

    expect(burst[0]).toMatchObject({ status: 'fulfilled', value: { userId: 1n } });
    expect(burst[1]).toMatchObject({ status: 'fulfilled', value: { userId: 2n, tags: ['a', 'b'] } });
    expect(burst[2]).toMatchObject({ status: 'fulfilled', value: { userId: 2n, tags: ['a', 'b'] } });
    expect(burst[3]).toMatchObject({ status: 'fulfilled', value: { userId: 3n } });
    expect(burst[4]).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ message: 'User not found' }),
    });
  });

  it('aborts pending batches cleanly on shutdown via clear() without corrupting subsequent batches', async () => {
    const loader = new BatchFlight<number, string>(
      async (ids) => ids.map((id) => `ok:${id}`),
      { maxBatchSize: 50, maxWindowMs: 5_000 },
    );

    const reqA = loader.load(1);
    const reqB = loader.load(2);
    expect(loader.pendingCount).toBe(2);

    const shutdownErr = new Error('server shutting down');
    expect(loader.clear(shutdownErr)).toBe(2);
    await expect(reqA).rejects.toBe(shutdownErr);
    await expect(reqB).rejects.toBe(shutdownErr);

    const reqC = loader.load(3);
    loader.flush();
    await expect(reqC).resolves.toBe('ok:3');
  });
});
