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

  it('requires a positive safe integer for maxConcurrentBatches', () => {
    for (const cap of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new BatchFlight(async () => [], { maxConcurrentBatches: cap }))
        .toThrow(/maxConcurrentBatches/);
    }
  });

  it('drains flushed batches in FIFO order as slots free up, even on errors', async () => {
    const starts: number[] = [];
    const release: Array<() => void> = [];
    const batch = new BatchFlight<number, number>(async ([key]) => {
      starts.push(key);
      await new Promise<void>((resolve) => { release[key] = resolve; });
      if (key === 2) throw new Error('failed');
      return [key];
    }, { maxBatchSize: 1, maxConcurrentBatches: 2 });

    const results = Promise.allSettled([1, 2, 3, 4].map((key) => batch.load(key)));
    await flushMicrotasks();
    expect(starts).toEqual([1, 2]);
    release[2]();
    await flushMicrotasks();
    expect(starts).toEqual([1, 2, 3]);
    release[1]();
    await flushMicrotasks();
    expect(starts).toEqual([1, 2, 3, 4]);
    release[3]();
    release[4]();
    expect((await results).map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  });

  it('clears waiting batches and the current window without cancelling active work', async () => {
    let finish!: () => void;
    const loader = vi.fn(async (keys: readonly number[]) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return keys;
    });
    const batch = new BatchFlight(loader, { maxBatchSize: 2, maxConcurrentBatches: 1 });
    const active = batch.load(1);
    batch.flush();
    const waiting = Promise.allSettled([2, 2, 3, 4].map((key) => batch.load(key)));
    expect(batch.pendingCount).toBe(3);
    expect(batch.clear('stop')).toBe(3);
    expect(batch.pendingCount).toBe(0);
    expect(await waiting).toEqual(Array(4).fill({ status: 'rejected', reason: 'stop' }));
    finish();
    await expect(active).resolves.toBe(1);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('keeps a slot until the loader settles even if the caller timed out', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const loader = vi.fn(async (keys: readonly number[]) => {
      if (keys[0] === 1) await new Promise<void>((resolve) => { finish = resolve; });
      return keys;
    });
    const batch = new BatchFlight(loader, { maxBatchSize: 1, maxConcurrentBatches: 1, timeoutMs: 10 });
    const timedOut = expect(batch.load(1)).rejects.toThrow();
    const next = batch.load(2);
    await vi.advanceTimersByTimeAsync(20);
    await timedOut;
    expect(loader).toHaveBeenCalledTimes(1);
    finish();
    await expect(next).resolves.toBe(2);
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

  it('dispatches a deduplicated loadMany as one batch when duplicates reach maxBatchSize', async () => {
    const batches: number[][] = [];
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        batches.push([...keys]);
        return keys.map((key) => `value:${key}`);
      },
      { maxBatchSize: 2, maxWindowMs: 50 },
    );

    const results = await batch.loadMany([1, 2, 1]);

    expect(batches).toEqual([[1, 2]]);
    expect(results).toEqual(['value:1', 'value:2', 'value:1']);
  });

  it('serves duplicates of a key flushed by maxBatchSize without arming a new window', async () => {
    vi.useFakeTimers();
    const batches: number[][] = [];
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        batches.push([...keys]);
        return keys.map((key) => `value:${key}`);
      },
      { maxBatchSize: 3, maxWindowMs: 50 },
    );

    const results = batch.loadMany([1, 2, 3, 1]);

    await vi.advanceTimersByTimeAsync(0);
    expect(batches).toEqual([[1, 2, 3]]);
    // The trailing duplicate reuses the in-flight batch, so no window timer is armed.
    expect(vi.getTimerCount()).toBe(0);
    await expect(results).resolves.toEqual(['value:1', 'value:2', 'value:3', 'value:1']);
  });

  it('still splits loadMany at maxBatchSize when more unique keys are queued than one batch', async () => {
    const batches: number[][] = [];
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        batches.push([...keys]);
        return keys.map((key) => `value:${key}`);
      },
      { maxBatchSize: 2, maxWindowMs: 50 },
    );

    const results = await batch.loadMany([1, 2, 3, 4, 1]);

    expect(batches).toEqual([[1, 2], [3, 4]]);
    expect(results).toEqual(['value:1', 'value:2', 'value:3', 'value:4', 'value:1']);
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

  it('coalesces duplicate keys across flushed/in-flight batches when coalesceInFlight is enabled', async () => {
    const batches: number[][] = [];
    const batch = new BatchFlight<number, string>(
      async (keys) => {
        batches.push([...keys]);
        await new Promise((r) => setTimeout(r, 10));
        return new Map(keys.map((k) => [k, `row:${k}`]));
      },
      { maxBatchSize: 2, maxWindowMs: 5, coalesceInFlight: true },
    );

    // 4 calls over 2 unique keys: indices 0,1 flush immediately; indices 2,3 coalesce onto in-flight entries!
    const results = await Promise.all([
      batch.load(1),
      batch.load(2),
      batch.load(1),
      batch.load(2),
    ]);
    expect(batches).toEqual([[1, 2]]);
    expect(results).toEqual(['row:1', 'row:2', 'row:1', 'row:2']);

    // Also verifies loadMany + clear cleanup allow fresh post-settlement loads
    const batch2 = new BatchFlight<number, string>(
      async (keys) => keys.map((k) => `fresh:${k}`),
      { maxBatchSize: 2, maxWindowMs: 50, maxConcurrentBatches: 1, coalesceInFlight: true },
    );
    const active = batch2.load(1);
    batch2.flush();
    const waiting = batch2.loadMany([2, 3, 2]);
    expect(batch2.clear('stop')).toBe(2);
    await expect(waiting).rejects.toBe('stop');
    await expect(active).resolves.toBe('fresh:1');
    await expect(batch2.load(2)).resolves.toBe('fresh:2');
  });

  it('adapts effectiveMaxBatchSize via Clipper AIMD when targetLatencyMs is set', async () => {
    for (const badTarget of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new BatchFlight(async (keys: readonly number[]) => keys, { targetLatencyMs: badTarget })).toThrow(RangeError);
    }

    let nowMs = 0;
    let deltaMs = 5;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => nowMs);
    try {
      const batch = new BatchFlight<number, number>(
        async (keys) => {
          nowMs += deltaMs;
          return keys.map((k) => k * 2);
        },
        { maxBatchSize: 8, maxWindowMs: 0, targetLatencyMs: 15 },
      );

      // Initial AIMD ceiling starts conservatively at ceil(maxBatchSize / 4) = 2
      expect(batch.effectiveMaxBatchSize).toBe(2);

      // Fast full batch meeting SLO -> additive increase (+1 -> 3)
      await expect(batch.loadMany([1, 2])).resolves.toEqual([2, 4]);
      expect(batch.effectiveMaxBatchSize).toBe(3);

      // Fast underfull batch (1 < 3) keeps current ceiling unchanged
      await expect(batch.loadMany([10])).resolves.toEqual([20]);
      expect(batch.effectiveMaxBatchSize).toBe(3);

      // Slow batch exceeding targetLatencyMs -> multiplicative decrease (floor(3 * 0.5) = 1)
      deltaMs = 40;
      await expect(batch.loadMany([1, 2, 3])).resolves.toEqual([2, 4, 6]);
      expect(batch.effectiveMaxBatchSize).toBe(1);

      // Failing slow batch also backs off safely (clamped >= 1)
      const failing = new BatchFlight<number, number>(
        async () => {
          nowMs += 30;
          throw new Error('slow boom');
        },
        { maxBatchSize: 8, maxWindowMs: 0, targetLatencyMs: 10 },
      );
      await expect(failing.loadMany([1, 2])).rejects.toThrow('slow boom');
      expect(failing.effectiveMaxBatchSize).toBe(1);
    } finally {
      perfSpy.mockRestore();
    }
  });

  it('covers non-object batch responses, synchronous abort before dispatch, fallback abort reason, and coalesceInFlight clear()', async () => {
    // null / primitive response triggers isReadonlyMap false branch cleanly
    const nullBatch = new BatchFlight<number, string>(
      async () => null as unknown as string[],
      { maxWindowMs: 0 },
    );
    await expect(nullBatch.load(1)).rejects.toThrow('Batch loader must return an array or Map');

    // clear() removes both FIFO waiting batches and pending window entries from inFlight map when coalesceInFlight is enabled
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const coalesceBatch = new BatchFlight<number, string>(
      async (keys) => {
        if (keys.includes(1)) {
          await firstGate;
        }
        return keys.map((k) => `v:${k}`);
      },
      { maxBatchSize: 1, maxConcurrentBatches: 1, maxWindowMs: 50, coalesceInFlight: true },
    );
    const activeCall = coalesceBatch.load(1); // occupies active slot
    const queuedCall = coalesceBatch.load(2); // sits in waiting FIFO queue
    const pendingBatch = new BatchFlight<number, string>(
      async (keys) => keys.map((k) => `p:${k}`),
      { maxBatchSize: 5, maxWindowMs: 50, coalesceInFlight: true },
    );
    const pendingCall = pendingBatch.load(9); // sits in open pending window
    expect(coalesceBatch.clear('stop')).toBe(1);
    expect(pendingBatch.clear('stop')).toBe(1);
    await expect(queuedCall).rejects.toBe('stop');
    await expect(pendingCall).rejects.toBe('stop');
    releaseFirst();
    await expect(activeCall).resolves.toBe('v:1');
    await expect(coalesceBatch.load(2)).resolves.toBe('v:2');
    await expect(pendingBatch.load(9)).resolves.toBe('p:9');

    // Sync timeout abort before microtask invokes batchFn skips batchFn and falls back when signal.reason is undefined
    const origSetTimeout = globalThis.setTimeout;
    let invoked = false;
    const fakeController = {
      signal: {
        aborted: false,
        reason: undefined as unknown,
        listeners: [] as Array<() => void>,
        addEventListener(_ev: string, fn: () => void) {
          this.listeners.push(fn);
        },
        removeEventListener(_ev: string, fn: () => void) {
          this.listeners = this.listeners.filter((l) => l !== fn);
        },
      },
      abort() {
        this.signal.aborted = true;
        for (const fn of [...this.signal.listeners]) fn();
      },
    };
    const acSpy = vi.spyOn(globalThis, 'AbortController').mockImplementation(
      function () {
        return fakeController as unknown as AbortController;
      },
    );
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms === 0) {
        fn();
        return 1 as unknown as ReturnType<typeof setTimeout>;
      }
      return origSetTimeout(fn, ms);
    }) as typeof setTimeout);

    const abortedBatch = new BatchFlight<number, string>(
      async () => {
        invoked = true;
        return ['never'];
      },
      { maxBatchSize: 1, timeoutMs: 0 },
    );
    await expect(abortedBatch.load(1)).rejects.toThrow('Batch operation aborted');
    expect(invoked).toBe(false);
    acSpy.mockRestore();
  });
});
