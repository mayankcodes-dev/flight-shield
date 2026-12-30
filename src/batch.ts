import { serializeKey } from './serializer.js';
import {
  createTimeoutError,
  raceWithAbort,
  unrefTimer,
  validateNonNegativeDuration,
} from './utils.js';

/**
 * Configuration options for `BatchFlight`.
 */
export interface BatchOptions<K> {
  /** Flush immediately once this many unique keys are queued. @default 50 */
  maxBatchSize?: number | undefined;
  /** Maximum number of unsettled batchFn calls. Excess batches wait in FIFO order. @default unbounded */
  maxConcurrentBatches?: number | undefined;
  /** Maximum milliseconds to accumulate keys before flushing. @default 10 */
  maxWindowMs?: number | undefined;
  /** Deterministic key serializer used to deduplicate keys and match `Map` responses. @default serializeKey */
  keySerializer?: ((key: K) => string) | undefined;
  /** Maximum duration in milliseconds before aborting `batchFn` via `AbortSignal`. */
  timeoutMs?: number | undefined;
  /**
   * When `true`, duplicate keys requested while an earlier batch carrying that
   * key is still waiting or executing share the in-flight entry instead of
   * issuing a redundant `batchFn` call (SingleFlight-style in-flight coalescing).
   * @default false
   */
  coalesceInFlight?: boolean | undefined;
  /**
   * Optional target latency SLO in milliseconds enabling Clipper-style AIMD
   * adaptive batch sizing (Crankshaw et al., USENIX NSDI 2017):
   * increases the effective batch cap by `+1` when a full batch finishes within
   * `targetLatencyMs`, and halves it on latency overshoot (clamped to `[1, maxBatchSize]`).
   */
  targetLatencyMs?: number | undefined;
}

type BatchValue<V> = V | Error;
type BatchResponse<K, V> =
  | ReadonlyArray<BatchValue<V>>
  | ReadonlyMap<K, BatchValue<V>>;
type BatchLoader<K, V> = (
  keys: readonly K[],
  signal: AbortSignal,
) => Promise<BatchResponse<K, V>>;

interface PendingKey<K, V> {
  key: K;
  serializedKey: string;
  promise: Promise<V>;
  resolve: (value: V) => void;
  reject: (reason?: unknown) => void;
}

class BatchItemError {
  constructor(readonly error: Error) {}
}

const DEFAULT_MAX_BATCH_SIZE = 50;
const DEFAULT_MAX_WINDOW_MS = 10;

function validateBatchSize(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('Batch operation aborted');
}

function isReadonlyMap<K, V>(value: unknown): value is ReadonlyMap<K, V> {
  if (value instanceof Map) {
    return true;
  }

  if (value === null || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Partial<ReadonlyMap<K, V>>;
  return typeof candidate.entries === 'function' && typeof candidate.has === 'function';
}

/**
 * Coalesces individual `.load()` calls made within a time/size window into a
 * single deduplicated `batchFn` invocation.
 *
 * `batchFn` must return either an Array aligned one-for-one with `keys`
 * (mismatch rejects the whole batch) or a `Map<K, V | Error>`.
 */
export class BatchFlight<K, V> {
  private readonly batchFn: BatchLoader<K, V>;
  private readonly maxBatchSize: number;
  private readonly maxConcurrentBatches: number;
  private readonly waiting: PendingKey<K, V>[][] = [];
  private active = 0;
  private readonly maxWindowMs: number;
  private readonly timeoutMs?: number | undefined;
  private readonly keySerializer: (key: K) => string;
  private readonly coalesceInFlight: boolean;
  private readonly targetLatencyMs?: number | undefined;
  private currentMaxBatchSize: number;
  private readonly pending = new Map<string, PendingKey<K, V>>();
  private readonly inFlight = new Map<string, PendingKey<K, V>>();
  private flushTimer?: ReturnType<typeof setTimeout> | undefined;

  /**
   * Creates a new `BatchFlight` instance that coalesces `.load()` calls.
   *
   * @param batchFn - Loader receiving deduplicated keys and an `AbortSignal`,
   *   returning an aligned array or a `Map<K, V | Error>`.
   * @param options - Optional batch size, window, concurrency, timeout, and AIMD settings.
   * @throws {RangeError} If `maxBatchSize` or `maxConcurrentBatches` is not a
   *   positive safe integer, `maxWindowMs`/`timeoutMs` is negative or non-finite,
   *   or `targetLatencyMs` is not finite and positive.
   */
  constructor(batchFn: BatchLoader<K, V>, options: BatchOptions<K> = {}) {
    this.batchFn = batchFn;
    this.maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    this.maxWindowMs = options.maxWindowMs ?? DEFAULT_MAX_WINDOW_MS;
    this.timeoutMs = options.timeoutMs;
    this.keySerializer = options.keySerializer ?? ((key) => serializeKey(key));
    this.coalesceInFlight = options.coalesceInFlight ?? false;
    this.targetLatencyMs = options.targetLatencyMs;

    validateBatchSize('maxBatchSize', this.maxBatchSize);
    if (options.maxConcurrentBatches !== undefined) {
      validateBatchSize('maxConcurrentBatches', options.maxConcurrentBatches);
    }
    this.maxConcurrentBatches = options.maxConcurrentBatches ?? Infinity;
    validateNonNegativeDuration('maxWindowMs', this.maxWindowMs);
    validateNonNegativeDuration('timeoutMs', this.timeoutMs);
    if (
      this.targetLatencyMs !== undefined &&
      (!Number.isFinite(this.targetLatencyMs) || this.targetLatencyMs <= 0)
    ) {
      throw new RangeError('targetLatencyMs must be a finite, positive number');
    }
    this.currentMaxBatchSize =
      this.targetLatencyMs === undefined
        ? this.maxBatchSize
        : Math.max(1, Math.ceil(this.maxBatchSize / 4));
  }

  /** Effective batch size ceiling (`maxBatchSize`, or AIMD-adapted value when `targetLatencyMs` is set). */
  get effectiveMaxBatchSize(): number {
    return this.currentMaxBatchSize;
  }

  /**
   * Queued entries across all waiting batches and the current window, excluding active work.
   *
   * @returns Total number of pending key entries awaiting dispatch.
   */
  get pendingCount(): number {
    return this.waiting.reduce((count, batch) => count + batch.length, this.pending.size);
  }

  /**
   * Queues `key` for the next batch flush and resolves with its individual value.
   *
   * @param key - Key to load through `batchFn`.
   * @returns Promise resolving to the value for `key`, or rejecting if the
   *   key serializer throws, the batch fails/times out, or `batchFn` returns an `Error` for `key`.
   */
  load(key: K): Promise<V> {
    try {
      const entry = this.enqueue(key);
      return entry.promise.catch((error: unknown) => {
        if (error instanceof BatchItemError) {
          throw error.error;
        }
        throw error;
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * Queues multiple keys, short-circuiting `[]`, and preserves per-item `Error`
   * entries instead of failing the whole batch.
   *
   * @param keys - Keys to load in a single pass.
   * @returns Promise resolving to an array aligned one-for-one with `keys`,
   *   containing each resolved value or per-item `Error`.
   * @throws Rejects without queueing any key if `keySerializer` throws, or if
   *   the underlying batch fails or times out.
   */
  async loadMany(keys: readonly K[]): Promise<Array<V | Error>> {
    if (keys.length === 0) {
      return [];
    }

    // Pre-serialize all keys before mutating pending so a throwing keySerializer
    // rejects cleanly without leaving partial entries queued.
    const serializedKeys = keys.map((key) => this.keySerializer(key));
    const entries = this.enqueueAll(keys, serializedKeys);
    return Promise.all(
      entries.map((entry) =>
        entry.promise.then(
          (value) => value,
          (error: unknown) => {
            if (error instanceof BatchItemError) {
              return error.error;
            }
            throw error;
          },
        ),
      ),
    );
  }

  private enqueue(key: K, precomputedSerializedKey?: string): PendingKey<K, V> {
    const serializedKey = precomputedSerializedKey ?? this.keySerializer(key);
    const existing =
      this.pending.get(serializedKey) ??
      (this.coalesceInFlight ? this.inFlight.get(serializedKey) : undefined);
    if (existing !== undefined) {
      return existing;
    }

    const entry = this.createEntry(key, serializedKey);
    if (this.pending.size >= this.currentMaxBatchSize) {
      this.flush();
    } else {
      this.scheduleFlush();
    }

    return entry;
  }

  /**
   * Queues every key of a single `loadMany` call in one pass.
   *
   * Keys already queued in the current window are reused. Keys dispatched by a
   * `maxBatchSize` flush during this call stay reachable through `seen`, so a
   * later duplicate resolves against its in-flight batch instead of opening a
   * fresh one behind the `maxWindowMs` timer.
   */
  private enqueueAll(
    keys: readonly K[],
    serializedKeys: readonly string[],
  ): PendingKey<K, V>[] {
    const entries: PendingKey<K, V>[] = [];
    const seen = new Map<string, PendingKey<K, V>>();

    for (let index = 0; index < keys.length; index += 1) {
      const serializedKey = serializedKeys[index]!;
      let entry =
        this.pending.get(serializedKey) ??
        (this.coalesceInFlight ? this.inFlight.get(serializedKey) : undefined) ??
        seen.get(serializedKey);
      if (entry === undefined) {
        entry = this.createEntry(keys[index]!, serializedKey);
        if (this.pending.size >= this.currentMaxBatchSize) {
          this.flush();
        }
      }
      seen.set(serializedKey, entry);
      entries.push(entry);
    }

    if (this.pending.size > 0) {
      this.scheduleFlush();
    }

    return entries;
  }

  private createEntry(key: K, serializedKey: string): PendingKey<K, V> {
    let resolve!: (value: V) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<V>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    const entry: PendingKey<K, V> = {
      key,
      serializedKey,
      promise,
      resolve,
      reject,
    };

    this.pending.set(serializedKey, entry);
    if (this.coalesceInFlight) {
      this.inFlight.set(serializedKey, entry);
    }
    return entry;
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) {
      return;
    }

    // Keep the flush timer ref'd while pending keys are queued so CLI scripts
    // and top-level-await ESM entrypoints do not exit before the batch runs.
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, this.maxWindowMs);
  }

  /**
   * Triggers an immediate flush of currently pending keys (no-op if empty).
   * Respects `maxConcurrentBatches` by queueing excess batches in FIFO order.
   */
  flush(): void {
    if (this.pending.size === 0) {
      return;
    }

    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }

    const entries = Array.from(this.pending.values());
    this.pending.clear();
    if (this.active >= this.maxConcurrentBatches) {
      this.waiting.push(entries);
      return;
    }
    this.startBatch(entries);
  }

  private startBatch(entries: PendingKey<K, V>[]): void {
    this.active++;
    void this.executeBatch(entries, entries.map(({ key }) => key));
  }

  private releaseSlot(): void {
    this.active--;
    const next = this.waiting.shift();
    if (next) this.startBatch(next);
  }

  /**
   * Cancels any active flush timer and rejects all currently pending waiters
   * (both the open window and FIFO-queued batches) with `reason`.
   *
   * @param reason - Optional rejection reason (defaults to `new Error('BatchFlight cleared')`).
   * @returns Number of cleared pending key entries.
   */
  clear(reason?: unknown): number {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }

    const count = this.pendingCount;
    if (count === 0) {
      return 0;
    }

    const entries = Array.from(this.pending.values());
    this.pending.clear();
    const rejection = reason !== undefined ? reason : new Error('BatchFlight cleared');
    for (const batch of this.waiting) {
      for (const entry of batch) {
        if (this.coalesceInFlight && this.inFlight.get(entry.serializedKey) === entry) {
          this.inFlight.delete(entry.serializedKey);
        }
        entry.reject(rejection);
      }
    }
    this.waiting.length = 0;
    for (const entry of entries) {
      if (this.coalesceInFlight && this.inFlight.get(entry.serializedKey) === entry) {
        this.inFlight.delete(entry.serializedKey);
      }
      entry.reject(rejection);
    }
    return count;
  }

  private async executeBatch(
    entries: readonly PendingKey<K, V>[],
    keys: readonly K[],
  ): Promise<void> {
    const startedAt = this.targetLatencyMs === undefined ? 0 : performance.now();
    try {
      const response = await this.invokeBatch(keys);
      if (this.targetLatencyMs !== undefined) {
        this.adaptBatchSize(keys.length, performance.now() - startedAt);
      }
      this.resolveBatch(entries, keys, response);
    } catch (error) {
      if (this.targetLatencyMs !== undefined) {
        this.adaptBatchSize(keys.length, performance.now() - startedAt);
      }
      for (const entry of entries) {
        entry.reject(error);
      }
    } finally {
      if (this.coalesceInFlight) {
        for (const entry of entries) {
          /* v8 ignore next -- defensive guard: active coalesceInFlight entries remain owned until settled */
          if (this.inFlight.get(entry.serializedKey) === entry) {
            this.inFlight.delete(entry.serializedKey);
          }
        }
      }
    }
  }

  // Clipper AIMD controller (NSDI 2017): +1 on SLO-meeting full batches, ×0.5 on overshoot.
  private adaptBatchSize(batchLength: number, elapsedMs: number): void {
    const target = this.targetLatencyMs!;
    if (elapsedMs > target) {
      this.currentMaxBatchSize = Math.max(1, Math.floor(this.currentMaxBatchSize * 0.5));
    } else if (batchLength >= this.currentMaxBatchSize) {
      this.currentMaxBatchSize = Math.min(this.maxBatchSize, this.currentMaxBatchSize + 1);
    }
  }

  private resolveBatch(
    entries: readonly PendingKey<K, V>[],
    keys: readonly K[],
    response: BatchResponse<K, V>,
  ): void {
    if (Array.isArray(response)) {
      if (response.length !== keys.length) {
        throw new Error(
          `Batch loader returned ${response.length} results for ${keys.length} keys; expected one result per key`,
        );
      }

      entries.forEach((entry, index) => {
        this.resolveEntry(entry, response[index]);
      });
      return;
    }

    if (isReadonlyMap<K, V>(response)) {
      const serializedResults = new Map<string, BatchValue<V>>();
      try {
        for (const [key, value] of response.entries()) {
          serializedResults.set(this.keySerializer(key), value);
        }
      } catch (error) {
        throw new Error(`Batch loader returned a map with an unserializable key: ${String(error)}`);
      }

      for (const entry of entries) {
        if (!serializedResults.has(entry.serializedKey)) {
          this.resolveEntry(entry, new Error(`Batch loader did not return a value for key ${entry.serializedKey}`));
          continue;
        }
        this.resolveEntry(entry, serializedResults.get(entry.serializedKey)!);
      }
      return;
    }

    throw new Error('Batch loader must return an array or Map');
  }

  private resolveEntry(entry: PendingKey<K, V>, value: BatchValue<V>): void {
    if (value instanceof Error) {
      entry.reject(new BatchItemError(value));
      return;
    }
    entry.resolve(value);
  }

  private invokeBatch(keys: readonly K[]): Promise<BatchResponse<K, V>> {
    const controller = new AbortController();
    const signal = controller.signal;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    if (this.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        controller.abort(createTimeoutError());
      }, this.timeoutMs);
      unrefTimer(timeoutTimer);
    }

    const operation = Promise.resolve().then(() => {
      if (signal.aborted) {
        return Promise.reject(abortReason(signal));
      }
      return this.batchFn(keys, signal);
    });

    // A timeout rejects callers, but a loader ignoring the signal may still be running.
    const release = () => this.releaseSlot();
    void operation.then(release, release);
    return raceWithAbort(operation, signal, abortReason).finally(() => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
    });
  }
}
