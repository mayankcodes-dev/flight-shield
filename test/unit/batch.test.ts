import { afterEach, describe, expect, it, vi } from 'vitest';
import { BatchFlight } from '../../src/index.js';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('BatchFlight', () => {
  it('validates constructor options (maxBatchSize, maxWindowMs, timeoutMs)', () => {
    const loader = async (keys: readonly number[]) => keys.map(String);

    for (const badSize of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new BatchFlight(loader, { maxBatchSize: badSize })).toThrow(RangeError);
    }
    expect(() => new BatchFlight(loader, { maxWindowMs: -1 })).toThrow(RangeError);
    expect(() => new BatchFlight(loader, { maxWindowMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => new BatchFlight(loader, { timeoutMs: -1 })).toThrow(RangeError);
  });

  it('flushes calls at the end of the time window', async () => {
    vi.useFakeTimers();
    const batches: number[][] = [];
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        batches.push([...keys]);
        return keys.map((key) => `value:${key}`);
      },
      { maxWindowMs: 15 },
    );

    const pending: Array<Promise<string>> = [];
    for (let key = 0; key < 10; key += 1) {
      pending.push(batch.load(key));
      await vi.advanceTimersByTimeAsync(1);
    }

    expect(batches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(6);
    await expect(Promise.all(pending)).resolves.toEqual(
      Array.from({ length: 10 }, (_, key) => `value:${key}`),
    );
    expect(batches).toEqual([Array.from({ length: 10 }, (_, key) => key)]);
  });

  it('flushes full batches immediately and leaves the remainder for the timer', async () => {
    const batches: number[][] = [];
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        batches.push([...keys]);
        return keys.map((key) => `value:${key}`);
      },
      { maxBatchSize: 5, maxWindowMs: 20 },
    );

    const pending = Array.from({ length: 12 }, (_, key) => batch.load(key));
    await flushMicrotasks();
    expect(batches.map((keys) => keys.length)).toEqual([5, 5]);

    await expect(Promise.all(pending)).resolves.toEqual(
      Array.from({ length: 12 }, (_, key) => `value:${key}`),
    );
    expect(batches.map((keys) => keys.length)).toEqual([5, 5, 2]);
  });

  it('deduplicates keys and demultiplexes individual errors', async () => {
    const batches: number[][] = [];
    const notFound = new Error('Not Found');
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        batches.push([...keys]);
        return keys.map((key) => (key === 2 ? notFound : `value:${key}`));
      },
      { maxWindowMs: 5 },
    );

    const results = await batch.loadMany([1, 2, 3, 2]);

    expect(batches).toEqual([[1, 2, 3]]);
    expect(results[0]).toBe('value:1');
    expect(results[1]).toBeInstanceOf(Error);
    expect((results[1] as Error).message).toBe('Not Found');
    expect(results[2]).toBe('value:3');
    expect(results[3]).toBeInstanceOf(Error);
    await expect(batch.load(2)).rejects.toBe(notFound);
  });

  it('rejects every key on array length mismatch or invalid return type', async () => {
    const mismatched = new BatchFlight<number, string>(async () => ['only-one'], { maxWindowMs: 1 });
    const res1 = await Promise.allSettled([mismatched.load(1), mismatched.load(2)]);
    expect(res1.every((r) => r.status === 'rejected')).toBe(true);
    expect((res1[0] as PromiseRejectedResult).reason).toMatchObject({
      message: expect.stringContaining('expected one result per key'),
    });

    const invalidReturn = new BatchFlight<number, string>(
      async () => ({ notAMap: true }) as unknown as string[],
      { maxWindowMs: 1 },
    );
    await expect(invalidReturn.load(1)).rejects.toThrow('Batch loader must return an array or Map');
  });

  it('supports Map, duck-typed ReadonlyMap, undefined values, object keys, and missing keys', async () => {
    type ObjKey = { id: number };
    const mapBatch = new BatchFlight<ObjKey, string | undefined>(
      async (keys) => {
        const result = new Map<ObjKey, string | undefined>();
        for (const key of keys) {
          if (key.id === 1) result.set({ id: key.id }, 'user:1');
          if (key.id === 2) result.set({ id: key.id }, undefined); // legitimate undefined value
          // id=3 intentionally omitted
        }
        return result;
      },
      { maxWindowMs: 5 },
    );

    const results = await mapBatch.loadMany([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(results[0]).toBe('user:1');
    expect(results[1]).toBeUndefined();
    expect(results[2]).toBeInstanceOf(Error);
    expect((results[2] as Error).message).toContain('did not return a value');

    // Duck-typed ReadonlyMap (non-instanceof Map)
    const customReadonlyMap = new BatchFlight<number, string>(
      async (keys) => ({
        has: (k: number) => keys.includes(k),
        entries: () => keys.map((k): [number, string] => [k, `custom:${k}`]).values(),
      }) as unknown as ReadonlyMap<number, string>,
      { maxWindowMs: 2 },
    );
    await expect(customReadonlyMap.loadMany([1, 2])).resolves.toEqual(['custom:1', 'custom:2']);
  });

  it('rejects cleanly when Map response contains an unserializable key', async () => {
    const batch = new BatchFlight<number, string>(
      async () => new Map([[1, 'ok']]) as unknown as ReadonlyMap<number, string>,
      {
        maxWindowMs: 2,
        keySerializer: (() => {
          let calls = 0;
          return () => {
            calls += 1;
            if (calls > 1) throw new Error('serialize failed on map key');
            return '1';
          };
        })(),
      },
    );

    await expect(batch.load(1)).rejects.toThrow('Batch loader returned a map with an unserializable key');
  });

  it('Bug 3.1: duplicate load() calls share waiters without leaks or cross-user contamination', async () => {
    let calls = 0;
    const batches: number[][] = [];
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        calls += 1;
        batches.push([...keys]);
        return keys.map((key) => `user:${key}`);
      },
      { maxWindowMs: 5 },
    );

    const [r1, r2, r3] = await Promise.all([batch.load(1), batch.load(1), batch.load(2)]);
    expect(calls).toBe(1);
    expect([r1, r2, r3]).toEqual(['user:1', 'user:1', 'user:2']);
    expect(batches).toEqual([[1, 2]]);

    const many = await batch.loadMany([1, 1, 2, 1, 2]);
    expect(many).toEqual(['user:1', 'user:1', 'user:2', 'user:1', 'user:2']);
    expect(batches[1]).toEqual([1, 2]);
  });

  it('Bug 3.3: loadMany([]) short-circuits without invoking batchFn or starting a timer', async () => {
    vi.useFakeTimers();
    let batchFnCalled = false;
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        batchFnCalled = true;
        return keys.map((k) => `val:${k}`);
      },
      { maxWindowMs: 10 },
    );

    const result = await batch.loadMany([]);
    expect(result).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(batchFnCalled).toBe(false);
  });

  it('aborts on timeoutMs and propagates synchronous batchFn throws', async () => {
    let aborted = false;
    const slow = new BatchFlight<number, string>(
      (_keys, signal) =>
        new Promise<string[]>(() => {
          signal.addEventListener('abort', () => {
            aborted = true;
          });
        }),
      { maxWindowMs: 1, timeoutMs: 25 },
    );

    await expect(slow.load(1)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(aborted).toBe(true);

    const throwing = new BatchFlight<number, string>(
      () => {
        throw new Error('sync batchFn error');
      },
      { maxWindowMs: 1 },
    );
    await expect(throwing.load(1)).rejects.toThrow('sync batchFn error');
  });

  it('rejects cleanly on keySerializer throws in load() and loadMany()', async () => {
    let batchFnCalled = false;
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        batchFnCalled = true;
        return keys.map((k) => `val:${k}`);
      },
      {
        maxWindowMs: 5,
        keySerializer: (k) => {
          if (k < 0) throw new RangeError('negative keys disallowed');
          return String(k);
        },
      },
    );

    await expect(batch.load(-1)).rejects.toThrow('negative keys disallowed');
    await expect(batch.loadMany([1, -1])).rejects.toThrow('negative keys disallowed');
    expect(batch.pendingCount).toBe(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(batchFnCalled).toBe(false);
  });

  it('keeps the event loop alive while a batch window is pending', async () => {
    const batch = new BatchFlight<number, string>(
      async (keys) => keys.map((k) => `val:${k}`),
      { maxWindowMs: 10 },
    );

    const pending = batch.load(1);
    const activeTimers = (process as unknown as { getActiveResourcesInfo?: () => string[] })
      .getActiveResourcesInfo?.();

    if (activeTimers !== undefined) {
      expect(activeTimers).toContain('Timeout');
    }

    await expect(pending).resolves.toBe('val:1');
  });

  it('tracks pendingCount, flushes via flush(), and clears via clear() without aborting running batches', async () => {
    vi.useFakeTimers();
    const batches: number[][] = [];
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        batches.push([...keys]);
        return keys.map((k) => `val:${k}`);
      },
      { maxWindowMs: 5_000 },
    );

    expect(batch.pendingCount).toBe(0);
    batch.flush();
    expect(batch.clear()).toBe(0);

    const p1 = batch.load(1);
    const p2 = batch.load(2);
    const p2Dup = batch.load(2);
    expect(batch.pendingCount).toBe(2);
    expect(vi.getTimerCount()).toBe(1);

    batch.flush();
    expect(batch.pendingCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await expect(Promise.all([p1, p2, p2Dup])).resolves.toEqual(['val:1', 'val:2', 'val:2']);

    // Default clear() error when reason is omitted
    const q1 = batch.load(10);
    expect(batch.clear()).toBe(1);
    await expect(q1).rejects.toThrow('BatchFlight cleared');

    // loadMany + custom clear reason + clean recovery afterwards
    const pMany = batch.loadMany([1, 2, 1]);
    expect(batch.pendingCount).toBe(2);
    const reason = new Error('shutting down');
    expect(batch.clear(reason)).toBe(2);
    await expect(pMany).rejects.toBe(reason);

    const afterClear = batch.load(3);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(afterClear).resolves.toBe('val:3');
    expect(batches).toEqual([[1, 2], [3]]);
  });
});
