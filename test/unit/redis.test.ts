import { describe, expect, it } from 'vitest';
import { createRedisAdapter, StampedeShield } from '../../src/index.js';

describe('createRedisAdapter', () => {
  it('auto-detects node-redis clients and preserves pxMs = ttlMs + staleTtlMs', async () => {
    const store = new Map<string, { value: string; px?: number | undefined }>();
    const nodeRedisMock = {
      isOpen: true,
      async get(key: string) {
        return store.get(key)?.value ?? null;
      },
      async set(key: string, value: string, options?: { PX?: number }) {
        store.set(key, { value, px: options?.PX });
        return 'OK';
      },
      async del(key: string) {
        return store.delete(key) ? 1 : 0;
      },
    };

    const adapter = createRedisAdapter<{ name: string }>(nodeRedisMock, { prefix: 'app:' });
    const shield = new StampedeShield(adapter);

    const value = await shield.getOrSet('user:1', async () => ({ name: 'Ada' }), {
      ttlMs: 10_000,
      staleTtlMs: 50_000,
    });

    expect(value).toEqual({ name: 'Ada' });
    expect(store.get('app:user:1')?.px).toBe(60_000);

    await shield.softPurge('user:1');
    const rawPurged = JSON.parse(store.get('app:user:1')!.value);
    expect(rawPurged.expiry).toBe(0);
    expect(rawPurged.value).toEqual({ name: 'Ada' });
  });

  it('auto-detects ioredis clients when status is a string (standalone or cluster)', async () => {
    const calls: unknown[][] = [];
    const store = new Map<string, string>();
    const ioRedisMock = {
      status: 'ready',
      async get(key: string) {
        return store.get(key) ?? null;
      },
      async set(key: string, value: string, pxToken: 'PX', pxMs: number) {
        calls.push([key, pxToken, pxMs]);
        store.set(key, value);
        return 'OK';
      },
      async del(key: string) {
        return store.delete(key) ? 1 : 0;
      },
    };

    const adapter = createRedisAdapter<string>(ioRedisMock);
    await adapter.set(
      'k1',
      { value: 'hello', deltaMs: 5, expiry: 100, staleExpiry: 200 },
      1_234.2,
    );

    expect(calls[0]).toEqual(['k1', 'PX', 1235]);
    expect((await adapter.get('k1'))?.value).toBe('hello');
    await adapter.delete('k1');
    expect(await adapter.get('k1')).toBeUndefined();
  });

  it('supports upstash mode (pre-parsed objects and lowercase px) and deletes when pxMs <= 0 or NaN', async () => {
    const store = new Map<string, { value: unknown; px?: number | undefined }>();
    const upstashMock = {
      async get<T>(key: string): Promise<T | null> {
        return (store.get(key)?.value as T) ?? null;
      },
      async set(key: string, value: unknown, options?: { px?: number | undefined }) {
        store.set(key, { value: JSON.parse(String(value)), px: options?.px });
        return 'OK';
      },
      async del(...keys: string[]) {
        let count = 0;
        for (const k of keys) {
          if (store.delete(k)) count += 1;
        }
        return count;
      },
    };

    const adapter = createRedisAdapter<number>(upstashMock, { mode: 'upstash' });
    await adapter.set('n', { value: 42, deltaMs: 1, expiry: 10, staleExpiry: 20 }, 500);
    expect(store.get('n')?.px).toBe(500);
    expect((await adapter.get('n'))?.value).toBe(42);

    await adapter.set('n', { value: 42, deltaMs: 1, expiry: 10, staleExpiry: 20 }, 0);
    expect(await adapter.get('n')).toBeUndefined();

    await adapter.set('n', { value: 42, deltaMs: 1, expiry: 10, staleExpiry: 20 }, Number.NaN);
    expect(await adapter.get('n')).toBeUndefined();
  });

  it('supports explicit mode override and custom serialize/deserialize functions', async () => {
    const store = new Map<string, string>();
    const customClient = {
      status: 'ignored-because-explicit-mode',
      async get(key: string) {
        return store.get(key) ?? null;
      },
      async set(key: string, value: string, options?: { PX?: number }) {
        store.set(key, `${options?.PX}:${value}`);
        return 'OK';
      },
      async del(key: string) {
        return store.delete(key) ? 1 : 0;
      },
    };

    const adapter = createRedisAdapter<bigint>(customClient, {
      mode: 'node-redis',
      prefix: 'v2:',
      serialize: (env) => JSON.stringify({ ...env, value: env.value.toString() }),
      deserialize: (raw) => {
        const idx = raw.indexOf(':');
        const parsed = JSON.parse(raw.slice(idx + 1)) as {
          value: string;
          deltaMs: number;
          expiry: number;
          staleExpiry: number;
        };
        return { ...parsed, value: BigInt(parsed.value) };
      },
    });

    await adapter.set(
      'id',
      { value: 9007199254740999n, deltaMs: 2, expiry: 50, staleExpiry: 100 },
      250,
    );
    expect(store.has('v2:id')).toBe(true);
    expect((await adapter.get('id'))?.value).toBe(9007199254740999n);
  });
});
