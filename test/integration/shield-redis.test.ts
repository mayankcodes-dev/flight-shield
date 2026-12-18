import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRedisAdapter,
  StampedeShield,
  type CacheOperation,
  type RedisClientLike,
} from '../../src/index.js';

interface StoredRecord {
  payload: string;
  expiresAt: number;
}

/**
 * Stateful in-memory Redis simulator enforcing real `PX` TTL expiration
 * and supporting outage injection for end-to-end integration tests.
 */
function createStatefulRedisHarness(dialect: 'node-redis' | 'ioredis' | 'upstash') {
  const store = new Map<string, StoredRecord>();
  let failNextOps = false;
  let nowOffsetMs = 0;

  const currentNow = () => Date.now() + nowOffsetMs;

  const readKey = (key: string): string | null => {
    if (failNextOps) throw new Error('ECONNRESET: simulated redis outage');
    const record = store.get(key);
    if (!record) return null;
    if (currentNow() >= record.expiresAt) {
      store.delete(key);
      return null;
    }
    return record.payload;
  };

  const writeKey = (key: string, payload: string, pxMs: number): void => {
    if (failNextOps) throw new Error('READONLY: simulated redis outage');
    store.set(key, { payload, expiresAt: currentNow() + pxMs });
  };

  const deleteKey = (key: string): number => {
    if (failNextOps) throw new Error('ECONNRESET: simulated redis delete outage');
    return store.delete(key) ? 1 : 0;
  };

  let client: RedisClientLike;
  if (dialect === 'ioredis') {
    client = {
      status: 'ready',
      async get(key: string) {
        return readKey(key);
      },
      async set(key: string, value: string, _pxToken: 'PX', pxMs: number) {
        writeKey(key, value, pxMs);
        return 'OK';
      },
      async del(key: string) {
        return deleteKey(key);
      },
    };
  } else if (dialect === 'upstash') {
    client = {
      async get<T>(key: string): Promise<T | null> {
        const raw = readKey(key);
        return raw === null ? null : (JSON.parse(raw) as T);
      },
      async set(key: string, value: unknown, options?: { px?: number }) {
        writeKey(key, String(value), options?.px ?? 0);
        return 'OK';
      },
      async del(...keys: string[]) {
        return keys.reduce((acc, k) => acc + deleteKey(k), 0);
      },
    };
  } else {
    client = {
      async get(key: string) {
        return readKey(key);
      },
      async set(key: string, value: string, options?: { PX?: number }) {
        writeKey(key, value, options?.PX ?? 0);
        return 'OK';
      },
      async del(key: string) {
        return deleteKey(key);
      },
    };
  }

  return {
    client,
    store,
    setOutage(down: boolean) {
      failNextOps = down;
    },
    advanceTime(ms: number) {
      nowOffsetMs += ms;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('integration: StampedeShield + createRedisAdapter full SWR & outage lifecycle', () => {
  it.each(['node-redis', 'ioredis', 'upstash'] as const)(
    'runs miss -> fresh -> softPurge -> background refresh -> PX expiration -> outage recovery (%s)',
    async (dialect) => {
      const redis = createStatefulRedisHarness(dialect);
      const adapter = createRedisAdapter<{ version: number; title: string }>(redis.client, {
        prefix: 'int:',
        mode: dialect === 'upstash' ? 'upstash' : 'auto',
      });
      const shield = new StampedeShield(adapter);

      let dbCalls = 0;
      let releaseSlowPrePurge!: (val: { version: number; title: string }) => void;
      const slowPrePurgeGate = new Promise<{ version: number; title: string }>((r) => {
        releaseSlowPrePurge = r;
      });
      const backgroundJobs: Promise<unknown>[] = [];
      const cacheErrors: Array<{ op: CacheOperation; key: string }> = [];

      // 1. Cold burst: 20 concurrent misses -> 1 DB call, pxMs = ttlMs + staleTtlMs = 250ms
      const coldBurst = await Promise.all(
        Array.from({ length: 20 }, () =>
          shield.getOrSetWithMeta(
            'doc:1',
            async () => {
              dbCalls += 1;
              await new Promise((r) => setTimeout(r, 10));
              return { version: 1, title: 'v1' };
            },
            {
              ttlMs: 100,
              staleTtlMs: 150,
              clone: true,
              beta: 0,
            },
          ),
        ),
      );
      expect(dbCalls).toBe(1);
      expect(coldBurst.every((r) => r.status === 'miss' && r.shared && r.coalescedCount === 20)).toBe(true);
      expect(redis.store.has('int:doc:1')).toBe(true);

      // 2. Fresh hit: 0 DB calls
      const fresh = await shield.getOrSetWithMeta(
        'doc:1',
        async () => {
          dbCalls += 1;
          return { version: 99, title: 'unexpected' };
        },
        { ttlMs: 100, staleTtlMs: 150, beta: 0 },
      );
      expect(fresh.status).toBe('fresh');
      expect(fresh.value).toEqual({ version: 1, title: 'v1' });
      expect(dbCalls).toBe(1);

      // 3. SoftPurge + waitUntil keeps SWR alive without stampeding; test caller abort immunity too
      await shield.softPurge('doc:1');
      const callerAborted = new AbortController();
      const staleRead = await shield.getOrSetWithMeta(
        'doc:1',
        async () => {
          dbCalls += 1;
          return slowPrePurgeGate;
        },
        {
          ttlMs: 100,
          staleTtlMs: 150,
          waitUntil: (p) => backgroundJobs.push(p),
          signal: callerAborted.signal,
        },
      );
      // Caller disconnects right after receiving stale response — must NOT cancel background refresh
      callerAborted.abort(new Error('client gone'));

      expect(staleRead.status).toBe('stale');
      expect(staleRead.revalidated).toBe(true);
      expect(staleRead.value.version).toBe(1);

      releaseSlowPrePurge({ version: 2, title: 'v2' });
      await Promise.all(backgroundJobs);
      expect(dbCalls).toBe(2);

      const postRefresh = await shield.getOrSetWithMeta(
        'doc:1',
        async () => ({ version: 99, title: 'unexpected' }),
        { ttlMs: 100, staleTtlMs: 150, beta: 0 },
      );
      expect(postRefresh.status).toBe('fresh');
      expect(postRefresh.value).toEqual({ version: 2, title: 'v2' });

      // 4. Advance virtual Redis clock past total PX lifetime (250ms) -> physical key expires
      redis.advanceTime(300);
      expect(await adapter.get('doc:1')).toBeUndefined();

      // 5. Simulate full Redis outage -> fail-open coalesces DB reads via onCacheError
      redis.setOutage(true);
      const outageResults = await Promise.all(
        Array.from({ length: 10 }, () =>
          shield.getOrSetWithMeta(
            'doc:1',
            async () => {
              dbCalls += 1;
              await new Promise((r) => setTimeout(r, 10));
              return { version: 3, title: 'v3-outage' };
            },
            {
              ttlMs: 100,
              staleTtlMs: 150,
              onCacheError: (_err, op, key) => {
                cacheErrors.push({ op, key });
              },
            },
          ),
        ),
      );

      expect(dbCalls).toBe(3);
      expect(outageResults.every((r) => r.cacheError && r.status === 'miss' && r.value.version === 3)).toBe(true);
      expect(cacheErrors.some((e) => e.op === 'get')).toBe(true);
      expect(cacheErrors.some((e) => e.op === 'set')).toBe(true);

      // 6. Redis recovers -> next miss repopulates Redis normally
      redis.setOutage(false);
      const recovered = await shield.getOrSetWithMeta(
        'doc:1',
        async () => {
          dbCalls += 1;
          return { version: 4, title: 'v4-recovered' };
        },
        { ttlMs: 100, staleTtlMs: 150, beta: 0 },
      );
      expect(recovered.cacheError).toBe(false);
      expect(recovered.status).toBe('miss');
      expect(recovered.value.version).toBe(4);
    },
  );
});
