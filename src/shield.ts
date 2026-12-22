import type { FlightOptions } from './singleflight.js';
import { SingleFlight } from './singleflight.js';
import { cloneValue, unrefTimer, validateNonNegativeDuration } from './utils.js';

/**
 * Envelope stored inside a CacheAdapter.
 *
 * - `value`       – the cached payload.
 * - `deltaMs`     – how long the previous loader took (ms). Used by XFetch (beta).
 * - `expiry`      – soft expiry (Date.now() + ttlMs).  After this, data is "stale".
 * - `staleExpiry` – hard expiry (expiry + staleTtlMs). After this, data is gone.
 *
 * **For adapter authors:** When persisting to Redis or another external store,
 * set the **physical key TTL** (e.g. Redis `PX`) to the `pxMs` argument of
 * `CacheAdapter.set()`, **not** `envelope.expiry`.  `pxMs` already equals
 * `ttlMs + staleTtlMs`, i.e. the total time the entry must remain stored so
 * that the stale-serving window works correctly.
 */
export interface ShieldEnvelope<T> {
  value: T;
  deltaMs: number;
  expiry: number;
  staleExpiry: number;
}

type MaybePromise<T> = T | Promise<T>;

/** Cache operation identifier passed to `onCacheError`. */
export type CacheOperation = 'get' | 'set' | 'delete';

/** Cache resolution status returned by `StampedeShield.getOrSetWithMeta()`. */
export type CacheHitStatus = 'fresh' | 'stale' | 'miss';

/** Result returned by `StampedeShield.getOrSetWithMeta()`. */
export interface ShieldResult<T> {
  /** Resolved payload (cloned per caller when `clone` is enabled). */
  value: T;
  /** Cache outcome for this call: `'fresh'`, `'stale'`, or `'miss'`. */
  status: CacheHitStatus;
  /** `true` when this call initiated an async SWR or XFetch background refresh. */
  revalidated: boolean;
  /** `true` when multiple callers coalesced on an upstream foreground load (`status === 'miss'`). */
  shared: boolean;
  /** Total callers coalesced onto the foreground flight (`0` on cache hits, `>= 1` on misses). */
  coalescedCount: number;
  /** `true` when a cache read or write errored and failed open via `onCacheError`. */
  cacheError: boolean;
}

/**
 * Snapshot of lifetime telemetry counters returned by `StampedeShield.getStats()`.
 */
export interface ShieldStats {
  /** Requests served with `status: 'fresh'`. */
  freshHits: number;
  /** Requests served with `status: 'stale'`. */
  staleHits: number;
  /** Requests served via cold/expired foreground upstream load (`status: 'miss'`). */
  misses: number;
  /** Background SWR / XFetch refreshes initiated. */
  backgroundRefreshes: number;
  /** Background refresh executions that failed or threw synchronously. */
  backgroundErrors: number;
  /** Fail-open cache errors handled via `onCacheError` (across `getOrSet*` and `softPurge`). */
  cacheErrors: number;
  /** `(freshHits + staleHits) / (freshHits + staleHits + misses)`, or `0` when no requests occurred. */
  hitRatio: number;
}

/**
 * Configuration options for `MemoryCacheAdapter`.
 */
export interface MemoryCacheAdapterOptions<T> {
  /** Maximum number of cached entries (positive safe integer). @default 1_000 */
  maxEntries?: number;
  /**
   * Optional byte-budget ceiling across all cached entries (positive safe integer).
   * When set, least-recently-used entries are evicted until `byteSize <= maxBytes`,
   * and single entries exceeding `maxBytes` are skipped cleanly.
   */
  maxBytes?: number;
  /**
   * Optional custom byte-size estimator per cached value and key.
   * Defaults to a zero-dependency UTF-8 / JSON size estimator.
   */
  sizeOf?: (value: T, key: string) => number;
}

/**
 * CacheAdapter — the contract custom cache backends must implement.
 *
 * `pxMs` in `set()` is the **hard storage lifetime** in milliseconds
 * (= `ttlMs + staleTtlMs`).  Use this — not `envelope.expiry` — when setting
 * the physical TTL on your store (e.g. `await redis.set(key, json, 'PX', pxMs)`).
 * `envelope.expiry` is the *soft* expiry used internally by StampedeShield to
 * decide when data becomes stale; the entry must stay alive in the store for
 * the full `pxMs` window so stale-serving can work.
 */
export interface CacheAdapter<T> {
  get(key: string): MaybePromise<ShieldEnvelope<T> | null | undefined>;
  set(key: string, envelope: ShieldEnvelope<T>, pxMs: number): MaybePromise<void>;
  delete(key: string): MaybePromise<void>;
}

export interface ShieldOptions<T> extends FlightOptions<T> {
  /**
   * How long (ms) a freshly loaded value is considered valid.
   *
   * Accepts a **static number** or a **function** that receives the loaded
   * value and returns a number.  Use the function form to implement
   * conditional TTLs — e.g. cache a `null` miss for only 5 s while caching a
   * real object for 5 min:
   *
   * ```ts
   * ttlMs: (val) => val === null ? 5_000 : 300_000
   * ```
   *
   * @default 60_000
   */
  ttlMs?: number | ((value: T) => number);

  /** How long (ms) a stale value may still be served while a background
   *  refresh is running.  Set to `0` to disable stale-while-revalidate.
   * @default 0
   */
  staleTtlMs?: number;

  /**
   * XFetch early-expiry aggressiveness.  Higher values trigger background
   * refreshes earlier (before the TTL expires).  `0` disables early refresh.
   * @default 1
   */
  beta?: number;

  /**
   * Called when a background (stale-while-revalidate) refresh fails.
   * If omitted, errors are silently swallowed so callers still receive stale data.
   */
  onBackgroundError?: (error: unknown, key: string) => void | Promise<void>;

  /**
   * Fail-open error hook invoked when `cache.get()`, `cache.set()`, or `cache.delete()`
   * throws or rejects (e.g. Redis connection hiccups or timeouts).
   *
   * When provided, cache read failures fall back cleanly to `loader` (still coalesced
   * through `SingleFlight`) and cache write failures return the loaded value instead of
   * crashing the request.
   */
  onCacheError?: (
    error: unknown,
    operation: CacheOperation,
    key: string,
  ) => void | Promise<void>;

  /**
   * Predicate called **after** the loader resolves.  Return `false` to skip
   * caching the result (e.g. cache misses, error sentinels, or partial data):
   *
   * ```ts
   * shouldCache: (val) => val !== null
   * ```
   *
   * When `false` is returned the value is still returned to the caller — it
   * just never enters the cache, so the next call will invoke the loader again.
   */
  shouldCache?: (value: T) => boolean;

  /**
   * Optional soft latency budget (ms) for stale entries (`expiry <= now < staleExpiry`).
   *
   * When set, `StampedeShield` starts (or joins) the coalesced refresh without
   * caller cancellation and waits up to `softTimeoutMs`. If the refresh succeeds
   * within the budget, the fresh value is returned (`status: 'fresh'`). If the
   * refresh exceeds `softTimeoutMs` (or fails within the budget), the stale value
   * is returned immediately (`status: 'stale'`) while the refresh continues in the
   * background (`waitUntil` / `onBackgroundError`).
   *
   * Hard `timeoutMs` continues to control the loader's upstream `AbortSignal`.
   */
  softTimeoutMs?: number;

  /**
   * Serverless / edge-runtime hook.  Pass the platform's `waitUntil` function
   * so that background SWR refreshes are kept alive after the HTTP response is
   * sent.  Without this, runtimes like Vercel, Cloudflare Workers and
   * Next.js App Router will kill the in-flight refresh promise:
   *
   * ```ts
   * // Next.js App Router / Vercel
   * import { unstable_after as waitUntil } from 'next/server';
   * shield.getOrSet(key, loader, { waitUntil });
   *
   * // Cloudflare Workers
   * shield.getOrSet(key, loader, { waitUntil: ctx.waitUntil.bind(ctx) });
   * ```
   */
  waitUntil?: (promise: Promise<unknown>) => void;
}

interface MemoryEntry<T> {
  envelope: ShieldEnvelope<T>;
  expiresAt: number;
  bytes: number;
}

interface NormalizedShieldOptions<T> {
  ttlMs: number | ((value: T) => number);
  staleTtlMs: number;
  beta: number;
  softTimeoutMs?: number;
  timeoutMs?: number;
  maxFlightWindowMs?: number;
  signal?: AbortSignal;
  clone?: ShieldOptions<T>['clone'];
  onBackgroundError?: ShieldOptions<T>['onBackgroundError'];
  onCacheError?: ShieldOptions<T>['onCacheError'];
  shouldCache?: ShieldOptions<T>['shouldCache'];
  waitUntil?: ShieldOptions<T>['waitUntil'];
}

interface InflightLoadState {
  purgeEpoch: number;
  writeSeq: number;
  activeCount: number;
}

interface LoadOutcome<T> {
  value: T;
  cacheWriteError: boolean;
}

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_STALE_TTL_MS = 0;
const DEFAULT_BETA = 1;

function getCallerAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function isThenable<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<T>).then === 'function'
  );
}

type BufferByteLengthFn = (input: string, encoding: 'utf8') => number;
const globalBuffer = (globalThis as { Buffer?: { byteLength?: BufferByteLengthFn } }).Buffer;
// Runtime-safe native UTF-8 byte counter (no node:* imports; falls back cleanly on Workers/browsers).
const fastUtf8ByteLength: BufferByteLengthFn | undefined =
  typeof globalBuffer?.byteLength === 'function'
    ? globalBuffer.byteLength.bind(globalBuffer)
    : undefined;

function utf8ByteLength(text: string): number {
  if (text.length >= 64 && fastUtf8ByteLength !== undefined) {
    return fastUtf8ByteLength(text, 'utf8');
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function estimateValueBytes(value: unknown, seen?: WeakSet<object>): number {
  if (value === null || value === undefined) {
    return 0;
  }
  switch (typeof value) {
    case 'string':
      return utf8ByteLength(value);
    case 'boolean':
      return 4;
    case 'number':
      return 8;
    case 'bigint':
      return utf8ByteLength(value.toString());
    case 'symbol':
      return utf8ByteLength(String(value));
    case 'function':
      return utf8ByteLength(value.name);
    case 'object': {
      if (value instanceof ArrayBuffer) {
        return value.byteLength;
      }
      if (ArrayBuffer.isView(value)) {
        return value.byteLength;
      }
      if (value instanceof Date) {
        return 24;
      }
      if (value instanceof RegExp) {
        return utf8ByteLength(value.source) + value.flags.length + 2;
      }
      const visited = seen ?? new WeakSet<object>();
      if (visited.has(value)) {
        return 0;
      }
      visited.add(value);
      if (Array.isArray(value)) {
        let total = 2;
        for (let i = 0; i < value.length; i += 1) {
          total += estimateValueBytes(value[i], visited);
        }
        return total;
      }
      if (value instanceof Map) {
        let total = 0;
        for (const [k, v] of value.entries()) {
          total += estimateValueBytes(k, visited) + estimateValueBytes(v, visited);
        }
        return total;
      }
      if (value instanceof Set) {
        let total = 0;
        for (const item of value.values()) {
          total += estimateValueBytes(item, visited);
        }
        return total;
      }
      // Walk enumerable own properties directly instead of allocating a JSON.stringify copy.
      const keys = Object.keys(value);
      let total = 2;
      const record = value as Record<string, unknown>;
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!;
        total += utf8ByteLength(key) + 3;
        try {
          total += estimateValueBytes(record[key], visited);
        } catch {
          total += 10;
        }
      }
      return total;
    }
    /* v8 ignore next 2 -- exhaustive typeof union */
    default:
      return 0;
  }
}

function estimateEntryBytes(value: unknown, key: string): number {
  return utf8ByteLength(key) + estimateValueBytes(value);
}

/**
 * Bounded in-memory LRU cache implementing `CacheAdapter<T>`.
 * Supports entry-count bounds (`maxEntries`) and optional byte-budget bounds (`maxBytes` / `sizeOf`).
 */
export class MemoryCacheAdapter<T> implements CacheAdapter<T> {
  readonly maxEntries: number;
  readonly maxBytes: number;
  private readonly sizeOf?: (value: T, key: string) => number;
  private readonly entries = new Map<string, MemoryEntry<T>>();
  private currentBytes = 0;

  constructor(maxEntries?: number);
  constructor(options?: MemoryCacheAdapterOptions<T>);
  constructor(maxEntriesOrOptions: number | MemoryCacheAdapterOptions<T> = 1_000) {
    const isNumber = typeof maxEntriesOrOptions === 'number';
    const maxEntries = isNumber
      ? maxEntriesOrOptions
      : maxEntriesOrOptions.maxEntries ?? 1_000;
    const maxBytes = isNumber
      ? undefined
      : maxEntriesOrOptions.maxBytes;
    const sizeOf = isNumber
      ? undefined
      : maxEntriesOrOptions.sizeOf;

    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive safe integer');
    }

    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
      throw new RangeError('maxBytes must be a positive safe integer');
    }

    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes ?? Number.POSITIVE_INFINITY;
    this.sizeOf = sizeOf;
  }

  get size(): number {
    this.removeExpired();
    return this.entries.size;
  }

  /** Total estimated bytes currently stored across non-expired entries. */
  get byteSize(): number {
    this.removeExpired();
    return this.currentBytes;
  }

  get(key: string): ShieldEnvelope<T> | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }

    if (entry.expiresAt <= Date.now()) {
      this.deleteEntry(key, entry);
      return undefined;
    }

    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.envelope;
  }

  set(key: string, envelope: ShieldEnvelope<T>, pxMs: number): void {
    validateNonNegativeDuration('pxMs', pxMs);

    const existing = this.entries.get(key);
    if (pxMs === 0) {
      if (existing !== undefined) {
        this.deleteEntry(key, existing);
      }
      return;
    }

    // Measure before mutating cache so a throwing sizeOf preserves any existing entry.
    const bytes = this.measureBytes(envelope.value, key);

    if (existing !== undefined) {
      this.deleteEntry(key, existing);
    }

    if (bytes > this.maxBytes) {
      return;
    }

    if (this.maxBytes !== Number.POSITIVE_INFINITY && this.currentBytes + bytes > this.maxBytes) {
      this.removeExpired();
    }

    this.entries.set(key, {
      envelope,
      expiresAt: Date.now() + pxMs,
      bytes,
    });
    this.currentBytes += bytes;

    while (this.entries.size > this.maxEntries || this.currentBytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value as [string, MemoryEntry<T>] | undefined;
      /* v8 ignore next 3 -- invariant guard: map is non-empty when size/bytes exceed positive bounds */
      if (oldest === undefined) {
        break;
      }
      this.deleteEntry(oldest[0], oldest[1]);
    }
  }

  delete(key: string): void {
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.deleteEntry(key, existing);
    }
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }

  private measureBytes(value: T, key: string): number {
    if (this.sizeOf === undefined) {
      return estimateEntryBytes(value, key);
    }
    const measured = this.sizeOf(value, key);
    if (!Number.isFinite(measured) || measured < 0) {
      throw new RangeError('sizeOf must return a finite, non-negative number');
    }
    return measured;
  }

  private deleteEntry(key: string, entry: MemoryEntry<T>): void {
    this.entries.delete(key);
    this.currentBytes = Math.max(0, this.currentBytes - entry.bytes);
  }

  private removeExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.deleteEntry(key, entry);
      }
    }
  }
}

type ShieldLoader<T> = (signal: AbortSignal) => Promise<T>;

/**
 * Stale-while-revalidate cache layer with XFetch probabilistic early-expiry
 * and in-flight single-flight deduplication.
 */
export class StampedeShield<T> {
  readonly cache: CacheAdapter<T>;
  readonly singleFlight: SingleFlight;
  private readonly backgroundRefreshes = new Map<string, Promise<void>>();
  private readonly backgroundOutcomes = new Map<string, Promise<LoadOutcome<T>>>();
  private readonly inflightLoadStates = new Map<string, InflightLoadState>();
  private freshHits = 0;
  private staleHits = 0;
  private misses = 0;
  private backgroundRefreshCount = 0;
  private backgroundErrorCount = 0;
  private cacheErrorCount = 0;

  constructor(
    cache: CacheAdapter<T> = new MemoryCacheAdapter<T>(),
    singleFlightInstance: SingleFlight = new SingleFlight(),
  ) {
    this.cache = cache;
    this.singleFlight = singleFlightInstance;
  }

  /** Returns a plain snapshot of lifetime cache telemetry counters. */
  getStats(): ShieldStats {
    const total = this.freshHits + this.staleHits + this.misses;
    return {
      freshHits: this.freshHits,
      staleHits: this.staleHits,
      misses: this.misses,
      backgroundRefreshes: this.backgroundRefreshCount,
      backgroundErrors: this.backgroundErrorCount,
      cacheErrors: this.cacheErrorCount,
      hitRatio: total === 0 ? 0 : (this.freshHits + this.staleHits) / total,
    };
  }

  /** Resets lifetime cache telemetry counters without disturbing cache state or in-flight work. */
  resetStats(): void {
    this.freshHits = 0;
    this.staleHits = 0;
    this.misses = 0;
    this.backgroundRefreshCount = 0;
    this.backgroundErrorCount = 0;
    this.cacheErrorCount = 0;
  }

  /**
   * Returns cached data (fresh or stale) when available, triggering at most
   * one coalesced background refresh when XFetch fires or the entry is stale,
   * or coalesces a cold/expired foreground load through `SingleFlight`.
   */
  getOrSet(
    key: string,
    loader: ShieldLoader<T>,
    options: ShieldOptions<T> = {},
  ): Promise<T> {
    try {
      this.validateOptions(options);
    } catch (error) {
      return Promise.reject(error);
    }

    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(getCallerAbortReason(signal));
    }

    // Zero-allocation synchronous fresh-hit fast path for MemoryCacheAdapter / Tiered L1 hits.
    let raw: MaybePromise<ShieldEnvelope<T> | null | undefined>;
    try {
      raw = this.cache.get(key);
    } catch (error) {
      if (options.onCacheError === undefined) {
        return Promise.reject(error);
      }
      return this.resolveAfterSyncCacheError(key, loader, options, error).then((r) => r.value);
    }

    if (!isThenable(raw)) {
      if (raw !== null && raw !== undefined) {
        const now = Date.now();
        if (now < raw.expiry) {
          const beta = options.beta ?? DEFAULT_BETA;
          if (beta > 0 && this.shouldTriggerXFetch(now, raw.deltaMs, beta, raw.expiry)) {
            this.ensureBackgroundRefresh(key, loader, this.normalizeOptions(options));
          }
          this.freshHits += 1;
          const clone = options.clone;
          return Promise.resolve(
            clone === undefined || clone === false ? raw.value : cloneValue(raw.value, clone),
          );
        }
      }
      return this.resolveWithEnvelope(key, loader, this.normalizeOptions(options), raw, false)
        .then((r) => r.value);
    }

    return this.resolveAfterAsyncGet(key, loader, this.normalizeOptions(options), raw)
      .then((r) => r.value);
  }

  /**
   * Executes `getOrSet` and returns cache telemetry (`status`, `revalidated`,
   * `shared`, `coalescedCount`, `cacheError`) alongside the resolved value.
   */
  getOrSetWithMeta(
    key: string,
    loader: ShieldLoader<T>,
    options: ShieldOptions<T> = {},
  ): Promise<ShieldResult<T>> {
    try {
      this.validateOptions(options);
    } catch (error) {
      return Promise.reject(error);
    }

    const signal = options.signal;
    if (signal?.aborted) {
      return Promise.reject(getCallerAbortReason(signal));
    }

    let raw: MaybePromise<ShieldEnvelope<T> | null | undefined>;
    try {
      raw = this.cache.get(key);
    } catch (error) {
      if (options.onCacheError === undefined) {
        return Promise.reject(error);
      }
      return this.resolveAfterSyncCacheError(key, loader, options, error);
    }

    if (!isThenable(raw)) {
      if (raw !== null && raw !== undefined) {
        const now = Date.now();
        if (now < raw.expiry) {
          const beta = options.beta ?? DEFAULT_BETA;
          const revalidated =
            beta > 0 && this.shouldTriggerXFetch(now, raw.deltaMs, beta, raw.expiry)
              ? this.ensureBackgroundRefresh(key, loader, this.normalizeOptions(options)).initiated
              : false;
          this.freshHits += 1;
          const clone = options.clone;
          return Promise.resolve({
            value: clone === undefined || clone === false ? raw.value : cloneValue(raw.value, clone),
            status: 'fresh',
            revalidated,
            shared: false,
            coalescedCount: 0,
            cacheError: false,
          });
        }
      }
      return this.resolveWithEnvelope(key, loader, this.normalizeOptions(options), raw, false);
    }

    return this.resolveAfterAsyncGet(key, loader, this.normalizeOptions(options), raw);
  }

  private shouldTriggerXFetch(now: number, deltaMs: number, beta: number, expiry: number): boolean {
    // Clamp Math.random() away from 0 so Math.log() never returns -Infinity,
    // and clamp deltaMs >= 1 so 0 * -Infinity never evaluates to NaN.
    const safeRandom = Math.max(Number.EPSILON, Math.random());
    const safeDelta = Math.max(1, deltaMs);
    return now - safeDelta * beta * Math.log(safeRandom) >= expiry;
  }

  private async resolveAfterSyncCacheError(
    key: string,
    loader: ShieldLoader<T>,
    options: ShieldOptions<T>,
    error: unknown,
  ): Promise<ShieldResult<T>> {
    const normalized = this.normalizeOptions(options);
    await this.reportCacheError(error, 'get', key, normalized.onCacheError!);
    if (normalized.signal?.aborted) {
      throw getCallerAbortReason(normalized.signal);
    }
    return this.resolveWithEnvelope(key, loader, normalized, undefined, true);
  }

  private async resolveAfterAsyncGet(
    key: string,
    loader: ShieldLoader<T>,
    normalized: NormalizedShieldOptions<T>,
    pendingGet: PromiseLike<ShieldEnvelope<T> | null | undefined>,
  ): Promise<ShieldResult<T>> {
    let envelope: ShieldEnvelope<T> | null | undefined;
    let cacheReadError = false;
    try {
      envelope = await pendingGet;
    } catch (error) {
      if (normalized.onCacheError === undefined) {
        throw error;
      }
      cacheReadError = true;
      await this.reportCacheError(error, 'get', key, normalized.onCacheError);
    }

    if (normalized.signal?.aborted) {
      throw getCallerAbortReason(normalized.signal);
    }

    return this.resolveWithEnvelope(key, loader, normalized, envelope, cacheReadError);
  }

  private async resolveWithEnvelope(
    key: string,
    loader: ShieldLoader<T>,
    normalized: NormalizedShieldOptions<T>,
    envelope: ShieldEnvelope<T> | null | undefined,
    cacheReadError: boolean,
  ): Promise<ShieldResult<T>> {
    const now = Date.now();

    if (envelope !== null && envelope !== undefined) {
      if (now < envelope.expiry) {
        const shouldRefresh =
          normalized.beta > 0 &&
          this.shouldTriggerXFetch(now, envelope.deltaMs, normalized.beta, envelope.expiry);

        const { initiated: revalidated } = shouldRefresh
          ? this.ensureBackgroundRefresh(key, loader, normalized)
          : { initiated: false };

        this.freshHits += 1;
        return {
          value: cloneValue(envelope.value, normalized.clone),
          status: 'fresh',
          revalidated,
          shared: false,
          coalescedCount: 0,
          cacheError: false,
        };
      }

      if (now < envelope.staleExpiry) {
        const { initiated: revalidated, promise: refreshPromise } =
          this.ensureBackgroundRefresh(key, loader, normalized);

        if (
          normalized.softTimeoutMs !== undefined &&
          normalized.softTimeoutMs > 0 &&
          refreshPromise !== undefined
        ) {
          const outcome = await this.raceSoftTimeout(
            refreshPromise,
            normalized.softTimeoutMs,
            normalized.signal,
          );
          if (outcome !== undefined) {
            this.freshHits += 1;
            return {
              value: cloneValue(outcome.value, normalized.clone),
              status: 'fresh',
              revalidated,
              shared: false,
              coalescedCount: 0,
              cacheError: outcome.cacheWriteError,
            };
          }
        }

        this.staleHits += 1;
        return {
          value: cloneValue(envelope.value, normalized.clone),
          status: 'stale',
          revalidated,
          shared: false,
          coalescedCount: 0,
          cacheError: false,
        };
      }
    }

    this.misses += 1;
    const flightResult = await this.singleFlight.doWithMeta(
      key,
      (signal) => this.loadAndStore(key, loader, normalized, signal),
      this.foregroundFlightOptions(normalized),
    );

    return {
      value: cloneValue(flightResult.value.value, normalized.clone),
      status: 'miss',
      revalidated: false,
      shared: flightResult.shared,
      coalescedCount: flightResult.coalescedCount,
      cacheError: cacheReadError || flightResult.value.cacheWriteError,
    };
  }

  private validateOptions(options: ShieldOptions<T>): void {
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    const staleTtlMs = options.staleTtlMs ?? DEFAULT_STALE_TTL_MS;
    const beta = options.beta ?? DEFAULT_BETA;

    // Static ttlMs is validated eagerly; function form is validated lazily in loadAndStore.
    if (typeof ttlMs === 'number') {
      validateNonNegativeDuration('ttlMs', ttlMs);
    } else if (typeof ttlMs !== 'function') {
      throw new TypeError('ttlMs must be a number or a function returning a number');
    }

    validateNonNegativeDuration('staleTtlMs', staleTtlMs);
    validateNonNegativeDuration('softTimeoutMs', options.softTimeoutMs);
    validateNonNegativeDuration('timeoutMs', options.timeoutMs);
    validateNonNegativeDuration('maxFlightWindowMs', options.maxFlightWindowMs);

    if (!Number.isFinite(beta) || beta < 0) {
      throw new RangeError('beta must be a finite, non-negative number');
    }

    if (typeof ttlMs === 'number' && !Number.isFinite(ttlMs + staleTtlMs)) {
      throw new RangeError('ttlMs + staleTtlMs must be finite');
    }
  }

  private normalizeOptions(options: ShieldOptions<T>): NormalizedShieldOptions<T> {
    return {
      ttlMs: options.ttlMs ?? DEFAULT_TTL_MS,
      staleTtlMs: options.staleTtlMs ?? DEFAULT_STALE_TTL_MS,
      beta: options.beta ?? DEFAULT_BETA,
      softTimeoutMs: options.softTimeoutMs,
      timeoutMs: options.timeoutMs,
      maxFlightWindowMs: options.maxFlightWindowMs,
      signal: options.signal,
      clone: options.clone,
      onBackgroundError: options.onBackgroundError,
      onCacheError: options.onCacheError,
      shouldCache: options.shouldCache,
      waitUntil: options.waitUntil,
    };
  }

  private foregroundFlightOptions(
    options: NormalizedShieldOptions<T>,
  ): FlightOptions<LoadOutcome<T>> {
    return {
      timeoutMs: options.timeoutMs,
      maxFlightWindowMs: options.maxFlightWindowMs,
      signal: options.signal,
    };
  }

  private backgroundFlightOptions(
    options: NormalizedShieldOptions<T>,
  ): FlightOptions<LoadOutcome<T>> {
    // Background SWR refreshes must never inherit the triggering caller's HTTP AbortSignal.
    return {
      timeoutMs: options.timeoutMs,
      maxFlightWindowMs: options.maxFlightWindowMs,
    };
  }

  private acquireKeyState(key: string): InflightLoadState {
    let state = this.inflightLoadStates.get(key);
    if (state === undefined) {
      state = { purgeEpoch: 0, writeSeq: 0, activeCount: 0 };
      this.inflightLoadStates.set(key, state);
    }
    state.activeCount += 1;
    return state;
  }

  private releaseKeyState(key: string, state: InflightLoadState): void {
    state.activeCount -= 1;
    if (state.activeCount === 0 && this.inflightLoadStates.get(key) === state) {
      this.inflightLoadStates.delete(key);
    }
  }

  private async loadAndStore(
    key: string,
    loader: ShieldLoader<T>,
    options: NormalizedShieldOptions<T>,
    signal: AbortSignal,
  ): Promise<LoadOutcome<T>> {
    const loadState = this.acquireKeyState(key);
    const capturedEpoch = loadState.purgeEpoch;

    try {
      const startedAt = performance.now();
      const value = await loader(signal);
      // Clamp deltaMs >= 1ms for XFetch calculations on sub-millisecond loaders.
      const deltaMs = Math.max(1, performance.now() - startedAt);

      // If softPurge ran while this load was in flight, avoid writing stale pre-purge
      // data back into the cache as fresh.
      if (loadState.purgeEpoch !== capturedEpoch) {
        return { value, cacheWriteError: false };
      }

      if (options.shouldCache !== undefined && !options.shouldCache(value)) {
        return { value, cacheWriteError: false };
      }

      const resolvedTtlMs = typeof options.ttlMs === 'function'
        ? options.ttlMs(value)
        : options.ttlMs;

      validateNonNegativeDuration('ttlMs (dynamic)', resolvedTtlMs);

      if (resolvedTtlMs === 0) {
        return { value, cacheWriteError: false };
      }

      const expiry = Date.now() + resolvedTtlMs;
      const envelope: ShieldEnvelope<T> = {
        value,
        deltaMs,
        expiry,
        staleExpiry: expiry + options.staleTtlMs,
      };

      if (loadState.purgeEpoch !== capturedEpoch) {
        return { value, cacheWriteError: false };
      }

      loadState.writeSeq += 1;

      try {
        await this.cache.set(key, envelope, resolvedTtlMs + options.staleTtlMs);
        return { value, cacheWriteError: false };
      } catch (error) {
        if (options.onCacheError === undefined) {
          throw error;
        }
        await this.reportCacheError(error, 'set', key, options.onCacheError);
        return { value, cacheWriteError: true };
      }
    } finally {
      this.releaseKeyState(key, loadState);
    }
  }

  /**
   * Stampede-safe cache invalidation.
   *
   * Unlike `cache.delete(key)` — which removes the entry entirely and causes a
   * thundering-herd on the next burst — `softPurge` zeroes out only the *fresh*
   * window (`expiry = 0`) while leaving the *stale* window intact.
   *
   * Result: the **very next** `getOrSet` call finds the entry stale, triggers
   * exactly **one** coalesced background refresh via `startBackgroundRefresh`,
   * and immediately returns the stale value to all concurrent callers.
   * No stampede. No blocking.
   *
   * Use this after a DB mutation instead of `cache.delete`:
   *
   * ```ts
   * await db.updateProduct(id, data);
   * await shield.softPurge(`product:${id}`);
   * // next read returns stale instantly, refreshes once in background
   * ```
   */
  async softPurge(
    key: string,
    options?: Pick<ShieldOptions<T>, 'onCacheError'>,
  ): Promise<void> {
    // Invalidate any in-flight load AND capture writeSeq before awaiting cache.get
    // so neither pre-mutation loads nor this softPurge can overwrite a newer fresh write.
    const keyState = this.acquireKeyState(key);
    keyState.purgeEpoch += 1;
    keyState.writeSeq += 1;
    const capturedWriteSeq = keyState.writeSeq;
    this.backgroundRefreshes.delete(key);
    this.backgroundOutcomes.delete(key);
    this.singleFlight.forget(key);

    try {
      const onCacheError = options?.onCacheError;
      let envelope: ShieldEnvelope<T> | null | undefined;
      try {
        envelope = await this.cache.get(key);
      } catch (error) {
        if (onCacheError === undefined) {
          throw error;
        }
        await this.reportCacheError(error, 'get', key, onCacheError);
        return;
      }

      if (envelope === null || envelope === undefined) {
        return;
      }

      // Skip write-back if a newer load wrote fresh data or another softPurge ran while awaiting get().
      if (keyState.writeSeq !== capturedWriteSeq) {
        return;
      }

      const purged: ShieldEnvelope<T> = {
        value: envelope.value,
        deltaMs: envelope.deltaMs,
        expiry: 0,
        staleExpiry: envelope.staleExpiry,
      };

      const remainingPxMs = Math.max(0, envelope.staleExpiry - Date.now());
      if (remainingPxMs === 0) {
        try {
          await this.cache.delete(key);
        } catch (error) {
          if (onCacheError === undefined) {
            throw error;
          }
          await this.reportCacheError(error, 'delete', key, onCacheError);
        }
        return;
      }

      try {
        await this.cache.set(key, purged, remainingPxMs);
      } catch (error) {
        if (onCacheError === undefined) {
          throw error;
        }
        await this.reportCacheError(error, 'set', key, onCacheError);
      }
    } finally {
      this.releaseKeyState(key, keyState);
    }
  }

  private ensureBackgroundRefresh(
    key: string,
    loader: ShieldLoader<T>,
    options: NormalizedShieldOptions<T>,
  ): { initiated: boolean; promise?: Promise<LoadOutcome<T>> } {
    if (this.backgroundRefreshes.has(key)) {
      return {
        initiated: false,
        promise: this.backgroundOutcomes.get(key),
      };
    }

    let refresh: Promise<LoadOutcome<T>>;
    try {
      refresh = this.singleFlight.do(
        key,
        (signal) => this.loadAndStore(key, loader, options, signal),
        this.backgroundFlightOptions(options),
      );
    } catch (error) {
      this.backgroundErrorCount += 1;
      void this.reportBackgroundError(key, error, options.onBackgroundError);
      return { initiated: false };
    }

    this.backgroundRefreshCount += 1;

    let work!: Promise<void>;
    work = refresh
      .then(() => undefined)
      .catch((error: unknown) => {
        this.backgroundErrorCount += 1;
        return this.reportBackgroundError(key, error, options.onBackgroundError);
      })
      .finally(() => {
        if (this.backgroundRefreshes.get(key) === work) {
          this.backgroundRefreshes.delete(key);
          this.backgroundOutcomes.delete(key);
        }
      });

    this.backgroundRefreshes.set(key, work);
    this.backgroundOutcomes.set(key, refresh);

    if (options.waitUntil !== undefined) {
      options.waitUntil(work);
    }

    return { initiated: true, promise: refresh };
  }

  private raceSoftTimeout(
    refreshPromise: Promise<LoadOutcome<T>>,
    softTimeoutMs: number,
    callerSignal: AbortSignal | undefined,
  ): Promise<LoadOutcome<T> | undefined> {
    return new Promise<LoadOutcome<T> | undefined>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (callerSignal !== undefined) {
          callerSignal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (value: LoadOutcome<T> | undefined): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      };

      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(getCallerAbortReason(callerSignal!));
      };

      if (callerSignal !== undefined) {
        callerSignal.addEventListener('abort', onAbort, { once: true });
        if (callerSignal.aborted) {
          onAbort();
          return;
        }
      }

      timer = setTimeout(() => {
        finish(undefined);
      }, softTimeoutMs);
      unrefTimer(timer);

      refreshPromise.then(
        (outcome) => {
          finish(outcome);
        },
        () => {
          // Errors are already routed to onBackgroundError via `work`; fall back to stale.
          finish(undefined);
        },
      );
    });
  }

  private async reportBackgroundError(
    key: string,
    error: unknown,
    handler: ShieldOptions<T>['onBackgroundError'],
  ): Promise<void> {
    if (handler === undefined) {
      return;
    }

    try {
      await handler(error, key);
    } catch {
      // Error hooks must not become unhandled background rejections.
    }
  }

  private async reportCacheError(
    error: unknown,
    operation: CacheOperation,
    key: string,
    handler: NonNullable<ShieldOptions<T>['onCacheError']>,
  ): Promise<void> {
    this.cacheErrorCount += 1;
    try {
      await handler(error, operation, key);
    } catch {
      // Cache error hooks must never become unhandled or fail open fallback.
    }
  }
}
