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
  /** Total callers coalesced onto a foreground flight (`0` if none, including background refreshes). */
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
  /** Requests served via an upstream load without a fresh cache result (`status: 'miss'`). */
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

/** Eviction policy used by `MemoryCacheAdapter` when at capacity. */
export type EvictionPolicy = 'lru' | 'sieve' | 's3-fifo';

/**
 * Configuration options for `MemoryCacheAdapter`.
 */
export interface MemoryCacheAdapterOptions<T> {
  /** Maximum number of cached entries (positive safe integer). @default 1_000 */
  maxEntries?: number | undefined;
  /**
   * Optional byte-budget ceiling across all cached entries (positive safe integer).
   * When set, evicted entries follow `evictionPolicy` until `byteSize <= maxBytes`,
   * and single entries exceeding `maxBytes` are skipped cleanly.
   */
  maxBytes?: number | undefined;
  /**
   * Optional custom byte-size estimator per cached value and key.
   * Defaults to a zero-dependency UTF-8 / structured-value size estimator.
   */
  sizeOf?: ((value: T, key: string) => number) | undefined;
  /**
   * Eviction algorithm when `maxEntries` or `maxBytes` is exceeded:
   * - `'lru'` (default): strict least-recently-used via `Map` insertion order.
   * - `'sieve'`: SIEVE (Zhang et al., USENIX NSDI 2024) — zero `Map` mutation
   *   on cache hits (`visited` flag + FIFO hand pointer), higher throughput and
   *   stronger scan resistance under skewed web traffic.
   * - `'s3-fifo'`: S3-FIFO (Yang et al., ACM SOSP 2023) — Small (10%), Main (90%),
   *   and Ghost FIFO queues with 2-bit frequency counters (0..3) for quick
   *   demotion of one-hit wonders and ghost-guided admission.
   * @default 'lru'
   */
  evictionPolicy?: EvictionPolicy | undefined;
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
  ttlMs?: number | ((value: T) => number) | undefined;

  /** How long (ms) a stale value may still be served while a background
   *  refresh is running.  Set to `0` to disable stale-while-revalidate.
   * @default 0
   */
  staleTtlMs?: number | undefined;

  /**
   * XFetch early-expiry aggressiveness.  Higher values trigger background
   * refreshes earlier (before the TTL expires).  `0` disables early refresh.
   * @default 1
   */
  beta?: number | undefined;

  /**
   * Called when a background (stale-while-revalidate) refresh fails.
   * If omitted, errors are silently swallowed so callers still receive stale data.
   */
  onBackgroundError?: ((error: unknown, key: string) => void | Promise<void>) | undefined;

  /**
   * Fail-open error hook invoked when `cache.get()`, `cache.set()`, or `cache.delete()`
   * throws or rejects (e.g. Redis connection hiccups or timeouts).
   *
   * When provided, cache read failures fall back cleanly to `loader` (still coalesced
   * through `SingleFlight`) and cache write failures return the loaded value instead of
   * crashing the request.
   */
  onCacheError?: ((
    error: unknown,
    operation: CacheOperation,
    key: string,
  ) => void | Promise<void>) | undefined;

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
  shouldCache?: ((value: T) => boolean) | undefined;

  /**
   * Optional soft latency budget (ms) for stale entries (`expiry <= now < staleExpiry`).
   *
   * When set, `StampedeShield` starts (or joins) the coalesced refresh without
   * caller cancellation and waits up to `softTimeoutMs`. If the refresh succeeds
   * within the budget, the loaded value is returned (`status: 'fresh'` after a
   * successful cache write; `'miss'` if caching was skipped or failed open). If the
   * refresh exceeds `softTimeoutMs` (or fails within the budget), the stale value
   * is returned immediately (`status: 'stale'`) while the refresh continues in the
   * background (`waitUntil` / `onBackgroundError`).
   *
   * Hard `timeoutMs` continues to control the loader's upstream `AbortSignal`.
   */
  softTimeoutMs?: number | undefined;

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
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
}

interface MemoryEntry<T> {
  key: string;
  envelope: ShieldEnvelope<T>;
  expiresAt: number;
  bytes: number;
  visited: boolean;
  freq: number;
  queue: 0 | 1;
  prev: MemoryEntry<T> | null;
  next: MemoryEntry<T> | null;
}

interface NormalizedShieldOptions<T> {
  ttlMs: number | ((value: T) => number);
  staleTtlMs: number;
  beta: number;
  softTimeoutMs?: number | undefined;
  timeoutMs?: number | undefined;
  maxFlightWindowMs?: number | undefined;
  signal?: AbortSignal | undefined;
  clone?: ShieldOptions<T>['clone'] | undefined;
  onBackgroundError?: ShieldOptions<T>['onBackgroundError'] | undefined;
  onCacheError?: ShieldOptions<T>['onCacheError'] | undefined;
  shouldCache?: ShieldOptions<T>['shouldCache'] | undefined;
  waitUntil?: ShieldOptions<T>['waitUntil'] | undefined;
}

interface InflightLoadState {
  purgeEpoch: number;
  writeSeq: number;
  activeCount: number;
}

interface LoadOutcome<T> {
  value: T;
  cacheWriteCompleted: boolean;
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
// Runtime-safe native UTF-8 byte counter (zero node:* imports; falls back cleanly on Workers/browsers).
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

const hasOwn = Object.prototype.hasOwnProperty;

function estimateOwnProperties(value: object, seen: WeakSet<object> | undefined): number {
  let total = 0;
  const record = value as Record<string, unknown>;
  for (const key in value) {
    if (!hasOwn.call(value, key)) {
      continue;
    }
    total += utf8ByteLength(key);
    try {
      const prop = record[key];
      if (prop !== null && prop !== undefined) {
        const t = typeof prop;
        if (t === 'string') {
          total += utf8ByteLength(prop as string);
        } else if (t === 'number') {
          total += 8;
        } else if (t === 'boolean') {
          total += 4;
        } else {
          if (seen === undefined) {
            seen = new WeakSet<object>();
            seen.add(value);
          }
          total += estimateValueBytes(prop, seen);
        }
      }
    } catch {
      // A throwing getter still costs its key, but its value cannot be measured.
    }
  }
  return total;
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
      // Single prototype compare skips 8 instanceof walks for plain JSON objects (immune to shadowed .constructor).
      if (seen === undefined && Object.getPrototypeOf(value) === Object.prototype) {
        return estimateOwnProperties(value, undefined);
      }

      if (value instanceof ArrayBuffer) {
        return value.byteLength;
      }
      if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
        return value.byteLength;
      }
      if (ArrayBuffer.isView(value)) {
        return value.byteLength;
      }
      if (value instanceof Date) {
        return 8;
      }
      if (value instanceof RegExp) {
        return utf8ByteLength(value.source) + utf8ByteLength(value.flags);
      }

      // Fast path for non-plain flat objects (e.g. Object.create(null) / class instances) without WeakSet.
      if (
        seen === undefined &&
        !Array.isArray(value) &&
        !(value instanceof Map) &&
        !(value instanceof Set) &&
        !(value instanceof Error) &&
        !(typeof URL !== 'undefined' && value instanceof URL) &&
        !(typeof URLSearchParams !== 'undefined' && value instanceof URLSearchParams) &&
        !(typeof Headers !== 'undefined' && value instanceof Headers)
      ) {
        return estimateOwnProperties(value, undefined);
      }

      const visited = seen ?? new WeakSet<object>();
      // Circular and shared references are counted once; recursing again would
      // overstate the budget without telling the caller anything new.
      if (visited.has(value)) {
        return 0;
      }
      visited.add(value);

      if (value instanceof Error) {
        let total = utf8ByteLength(value.name) + utf8ByteLength(value.message);
        if (typeof value.stack === 'string') {
          total += utf8ByteLength(value.stack);
        }
        if ('cause' in value) {
          total += estimateValueBytes(value.cause, visited);
        }
        return total + estimateOwnProperties(value, visited);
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
      if (Array.isArray(value)) {
        let total = 0;
        for (let i = 0; i < value.length; i += 1) {
          total += estimateValueBytes(value[i], visited);
        }
        return total;
      }
      if (typeof URL !== 'undefined' && value instanceof URL) {
        return utf8ByteLength(value.href) + estimateOwnProperties(value, visited);
      }
      if (typeof URLSearchParams !== 'undefined' && value instanceof URLSearchParams) {
        let total = 0;
        for (const [k, v] of value.entries()) {
          total += utf8ByteLength(k) + utf8ByteLength(v);
        }
        return total + estimateOwnProperties(value, visited);
      }
      if (typeof Headers !== 'undefined' && value instanceof Headers) {
        let total = 0;
        for (const [name, val] of value.entries()) {
          total += utf8ByteLength(name) + utf8ByteLength(val);
        }
        return total + estimateOwnProperties(value, visited);
      }

      return estimateOwnProperties(value, visited);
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
 * Bounded in-memory cache implementing `CacheAdapter<T>` with pluggable
 * `'lru'` (default), `'sieve'` (USENIX NSDI 2024), or `'s3-fifo'` (ACM SOSP 2023)
 * eviction, entry-count bounds (`maxEntries`), optional byte-budget bounds
 * (`maxBytes` / `sizeOf`), and O(1) earliest-expiry tracking.
 */
export class MemoryCacheAdapter<T> implements CacheAdapter<T> {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly evictionPolicy: EvictionPolicy;
  private readonly isSieve: boolean;
  private readonly isS3Fifo: boolean;
  private readonly sizeOf?: ((value: T, key: string) => number) | undefined;
  private readonly entries = new Map<string, MemoryEntry<T>>();
  private currentBytes = 0;
  private minExpiresAt = Number.POSITIVE_INFINITY;
  private sieveHead: MemoryEntry<T> | null = null;
  private sieveTail: MemoryEntry<T> | null = null;
  private sieveHand: MemoryEntry<T> | null = null;
  private readonly s3Small = new Map<string, MemoryEntry<T>>();
  private readonly s3Main = new Map<string, MemoryEntry<T>>();
  private readonly s3Ghost = new Map<string, true>();
  private s3SmallBytes = 0;
  private readonly s3SmallMaxEntries: number;
  private readonly s3SmallMaxBytes: number;

  /**
   * Creates an in-memory cache adapter bounded by `maxEntries` (default `1_000`).
   *
   * @param maxEntries - Maximum number of entries using the default `'lru'` policy.
   * @throws {RangeError} If `maxEntries` is not a positive safe integer.
   */
  constructor(maxEntries?: number);
  /**
   * Creates an in-memory cache adapter with custom capacity, sizing, and eviction policy.
   *
   * @param options - Capacity (`maxEntries`, `maxBytes`), custom `sizeOf`, and `evictionPolicy`.
   * @throws {RangeError} If `maxEntries` or `maxBytes` is not a positive safe
   *   integer, or if `evictionPolicy` is not `'lru'`, `'sieve'`, or `'s3-fifo'`.
   */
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
    const evictionPolicy: EvictionPolicy = isNumber
      ? 'lru'
      : maxEntriesOrOptions.evictionPolicy ?? 'lru';

    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive safe integer');
    }

    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
      throw new RangeError('maxBytes must be a positive safe integer');
    }

    if (evictionPolicy !== 'lru' && evictionPolicy !== 'sieve' && evictionPolicy !== 's3-fifo') {
      throw new RangeError("evictionPolicy must be 'lru', 'sieve', or 's3-fifo'");
    }

    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes ?? Number.POSITIVE_INFINITY;
    this.sizeOf = sizeOf;
    this.evictionPolicy = evictionPolicy;
    this.isSieve = evictionPolicy === 'sieve';
    this.isS3Fifo = evictionPolicy === 's3-fifo';
    this.s3SmallMaxEntries = Math.max(1, Math.floor(this.maxEntries * 0.1));
    this.s3SmallMaxBytes =
      this.maxBytes === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY
        : Math.max(1, Math.floor(this.maxBytes * 0.1));
  }

  /**
   * Number of non-expired entries currently stored in memory.
   *
   * @returns Live entry count after lazily pruning expired entries.
   */
  get size(): number {
    this.removeExpired(Date.now());
    return this.entries.size;
  }

  /**
   * Total estimated bytes currently stored across non-expired entries.
   *
   * @returns Live byte usage after lazily pruning expired entries.
   */
  get byteSize(): number {
    this.removeExpired(Date.now());
    return this.currentBytes;
  }

  /** Check for a live entry without affecting the eviction policy. */
  has(key: string): boolean {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return false;
    }
    if (entry.expiresAt <= Date.now()) {
      this.deleteEntry(key, entry);
      return false;
    }
    return true;
  }

  /** Return a snapshot of live keys in LRU-to-MRU order under lru, or insertion order under sieve and s3-fifo. */
  keys(): string[] {
    this.removeExpired(Date.now());
    return Array.from(this.entries.keys());
  }

  /**
   * Looks up `key` in memory, deleting and returning `undefined` if expired.
   *
   * @param key - Cache key to look up.
   * @returns The cached `ShieldEnvelope<T>`, or `undefined` when missing or expired.
   */
  get(key: string): ShieldEnvelope<T> | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }

    if (entry.expiresAt <= Date.now()) {
      this.deleteEntry(key, entry);
      return undefined;
    }

    if (this.isSieve) {
      // SIEVE hit path (NSDI 2024): single flag write, zero Map/list mutation.
      if (!entry.visited) {
        entry.visited = true;
      }
      return entry.envelope;
    }

    if (this.isS3Fifo) {
      // S3-FIFO hit path (SOSP 2023): 2-bit saturating counter (0..3), zero Map mutation.
      if (entry.freq < 3) {
        entry.freq += 1;
      }
      return entry.envelope;
    }

    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.envelope;
  }

  /**
   * Stores `envelope` under `key` for `pxMs` milliseconds, evicting entries as
   * needed to satisfy `maxEntries` and `maxBytes`.
   *
   * @param key - Cache key to write.
   * @param envelope - Shield metadata and cached payload.
   * @param pxMs - Hard storage lifetime in milliseconds (`0` removes any existing entry).
   * @throws {RangeError} If `pxMs` is negative or non-finite.
   */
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

    const now = Date.now();
    if (
      this.entries.size >= this.maxEntries ||
      (this.maxBytes !== Number.POSITIVE_INFINITY && this.currentBytes + bytes > this.maxBytes)
    ) {
      this.removeExpired(now);
    }

    const expiresAt = now + pxMs;
    if (expiresAt < this.minExpiresAt) {
      this.minExpiresAt = expiresAt;
    }

    const entry: MemoryEntry<T> = {
      key,
      envelope,
      expiresAt,
      bytes,
      visited: false,
      freq: 0,
      queue: 0,
      prev: null,
      next: null,
    };

    this.entries.set(key, entry);
    this.currentBytes += bytes;

    if (this.isSieve) {
      entry.next = this.sieveHead;
      if (this.sieveHead !== null) {
        this.sieveHead.prev = entry;
      } else {
        this.sieveTail = entry;
      }
      this.sieveHead = entry;
      if (this.sieveHand === null) {
        this.sieveHand = this.sieveTail;
      }
      while (this.entries.size > this.maxEntries || this.currentBytes > this.maxBytes) {
        /* v8 ignore next 3 -- invariant guard: sieveTail is non-null when size/bytes exceed positive bounds */
        if (!this.evictSieve()) {
          break;
        }
      }
      return;
    }

    if (this.isS3Fifo) {
      if (this.s3Ghost.has(key)) {
        this.s3Ghost.delete(key);
        entry.queue = 1;
        this.s3Main.set(key, entry);
      } else {
        entry.queue = 0;
        this.s3Small.set(key, entry);
        this.s3SmallBytes += bytes;
      }
      while (this.entries.size > this.maxEntries || this.currentBytes > this.maxBytes) {
        /* v8 ignore next 3 -- invariant guard: s3Small or s3Main is non-empty when size/bytes exceed positive bounds */
        if (!this.evictS3Fifo()) {
          break;
        }
      }
      return;
    }

    while (this.entries.size > this.maxEntries || this.currentBytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value as [string, MemoryEntry<T>] | undefined;
      /* v8 ignore next 3 -- invariant guard: map is non-empty when size/bytes exceed positive bounds */
      if (oldest === undefined) {
        break;
      }
      this.deleteEntry(oldest[0], oldest[1]);
    }
  }

  /**
   * Removes `key` from memory if present (no-op if missing).
   *
   * @param key - Cache key to delete.
   */
  delete(key: string): void {
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.deleteEntry(key, existing);
    }
  }

  /** Removes all cached entries and resets byte accounting and eviction metadata. */
  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
    this.minExpiresAt = Number.POSITIVE_INFINITY;
    this.sieveHead = null;
    this.sieveTail = null;
    this.sieveHand = null;
    this.s3Small.clear();
    this.s3Main.clear();
    this.s3Ghost.clear();
    this.s3SmallBytes = 0;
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

  private unlinkSieve(entry: MemoryEntry<T>): void {
    if (this.sieveHand === entry) {
      this.sieveHand = entry.prev !== null ? entry.prev : this.sieveTail === entry ? null : this.sieveTail;
    }
    if (entry.prev !== null) {
      entry.prev.next = entry.next;
    } else {
      /* v8 ignore next -- invariant guard: sole node with prev === null in intrusive list is sieveHead */
      if (this.sieveHead === entry) {
        this.sieveHead = entry.next;
      }
    }
    if (entry.next !== null) {
      entry.next.prev = entry.prev;
    } else {
      /* v8 ignore next -- invariant guard: sole node with next === null in intrusive list is sieveTail */
      if (this.sieveTail === entry) {
        this.sieveTail = entry.prev;
      }
    }
    entry.prev = null;
    entry.next = null;
  }

  private evictSieve(): boolean {
    /* v8 ignore next 3 -- invariant guard: callers ensure size/bytes exceed positive bounds */
    if (this.sieveTail === null) {
      return false;
    }
    /* v8 ignore next -- invariant guard: sieveHand stays non-null while entries exist */
    let current = this.sieveHand ?? this.sieveTail;
    while (current.visited) {
      current.visited = false;
      /* v8 ignore next -- invariant guard: newly inserted sieveHead has visited=false, halting before prev is null */
      current = current.prev ?? this.sieveTail;
    }
    const nextHand = current.prev;
    this.deleteEntry(current.key, current);
    this.sieveHand = nextHand ?? this.sieveTail;
    return true;
  }

  private evictS3Fifo(): boolean {
    const smallOver =
      this.s3Small.size > this.s3SmallMaxEntries ||
      (this.maxBytes !== Number.POSITIVE_INFINITY && this.s3SmallBytes > this.s3SmallMaxBytes);
    if (this.s3Small.size > 0 && (smallOver || this.s3Main.size === 0)) {
      return this.evictS3Small();
    }
    return this.evictS3Main();
  }

  private evictS3Small(): boolean {
    while (this.s3Small.size > 0) {
      const oldest = this.s3Small.entries().next().value as [string, MemoryEntry<T>];
      const [key, entry] = oldest;
      if (entry.freq > 0) {
        this.s3Small.delete(key);
        this.s3SmallBytes = Math.max(0, this.s3SmallBytes - entry.bytes);
        entry.queue = 1;
        entry.freq = 0;
        this.s3Main.set(key, entry);
        // Promoting from Small into Main does not reduce total occupancy yet;
        // continue until an unvisited entry is actually evicted from Main or Small.
        const mainCap = Math.max(1, this.maxEntries - this.s3SmallMaxEntries);
        if (this.s3Main.size > mainCap) {
          this.evictS3Main();
          return true;
        }
        continue;
      }
      this.deleteEntry(key, entry);
      const ghostCap = Math.min(this.maxEntries, Math.max(16, this.entries.size));
      if (this.s3Ghost.size >= ghostCap) {
        const oldestGhost = this.s3Ghost.keys().next().value as string | undefined;
        /* v8 ignore next -- invariant guard: ghostCap >= 1 guarantees at least one entry */
        if (oldestGhost !== undefined) {
          this.s3Ghost.delete(oldestGhost);
        }
      }
      this.s3Ghost.set(key, true);
      return true;
    }
    return this.evictS3Main();
  }

  private evictS3Main(): boolean {
    while (this.s3Main.size > 0) {
      const oldest = this.s3Main.entries().next().value as [string, MemoryEntry<T>];
      const [key, entry] = oldest;
      if (entry.freq > 0) {
        entry.freq -= 1;
        this.s3Main.delete(key);
        this.s3Main.set(key, entry);
        continue;
      }
      this.deleteEntry(key, entry);
      return true;
    }
    /* v8 ignore next -- invariant guard: evictS3Main only runs when s3Main is non-empty */
    return false;
  }

  private deleteEntry(key: string, entry: MemoryEntry<T>): void {
    this.entries.delete(key);
    this.currentBytes = Math.max(0, this.currentBytes - entry.bytes);
    if (this.isSieve) {
      this.unlinkSieve(entry);
    } else if (this.isS3Fifo) {
      if (entry.queue === 0) {
        this.s3Small.delete(key);
        this.s3SmallBytes = Math.max(0, this.s3SmallBytes - entry.bytes);
      } else {
        this.s3Main.delete(key);
      }
    }
  }

  private removeExpired(now: number): void {
    // O(1) skip when no entry in the cache can possibly be expired yet.
    if (now < this.minExpiresAt) {
      return;
    }
    let nextMin = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.deleteEntry(key, entry);
      } else if (entry.expiresAt < nextMin) {
        nextMin = entry.expiresAt;
      }
    }
    this.minExpiresAt = nextMin;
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

  /**
   * Returns a plain snapshot of lifetime cache telemetry counters.
   *
   * @returns Copy of `ShieldStats` (`freshHits`, `staleHits`, `misses`,
   *   `backgroundRefreshes`, `backgroundErrors`, `cacheErrors`, and `hitRatio`).
   */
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

  /**
   * Resets all lifetime cache telemetry counters to `0` without disturbing
   * cached entries or in-flight work.
   */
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
            if (outcome.cacheWriteCompleted) {
              this.freshHits += 1;
            } else {
              this.misses += 1;
            }
            return {
              value: cloneValue(outcome.value, normalized.clone),
              status: outcome.cacheWriteCompleted ? 'fresh' : 'miss',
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
    const ttlMs = options.ttlMs;
    const staleTtlMs = options.staleTtlMs;
    const beta = options.beta;

    if (ttlMs !== undefined) {
      if (typeof ttlMs === 'number') {
        if (!Number.isFinite(ttlMs) || ttlMs < 0) {
          throw new RangeError('ttlMs must be a finite, non-negative number');
        }
      } else if (typeof ttlMs !== 'function') {
        throw new TypeError('ttlMs must be a number or a function returning a number');
      }
    }

    if (staleTtlMs !== undefined && (!Number.isFinite(staleTtlMs) || staleTtlMs < 0)) {
      throw new RangeError('staleTtlMs must be a finite, non-negative number');
    }

    if (options.softTimeoutMs !== undefined && (!Number.isFinite(options.softTimeoutMs) || options.softTimeoutMs < 0)) {
      throw new RangeError('softTimeoutMs must be a finite, non-negative number');
    }

    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0)) {
      throw new RangeError('timeoutMs must be a finite, non-negative number');
    }

    if (options.maxFlightWindowMs !== undefined && (!Number.isFinite(options.maxFlightWindowMs) || options.maxFlightWindowMs < 0)) {
      throw new RangeError('maxFlightWindowMs must be a finite, non-negative number');
    }

    if (beta !== undefined && (!Number.isFinite(beta) || beta < 0)) {
      throw new RangeError('beta must be a finite, non-negative number');
    }

    if (typeof ttlMs === 'number' && staleTtlMs !== undefined && !Number.isFinite(ttlMs + staleTtlMs)) {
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
        return { value, cacheWriteCompleted: false, cacheWriteError: false };
      }

      if (options.shouldCache !== undefined && !options.shouldCache(value)) {
        return { value, cacheWriteCompleted: false, cacheWriteError: false };
      }

      const resolvedTtlMs = typeof options.ttlMs === 'function'
        ? options.ttlMs(value)
        : options.ttlMs;

      validateNonNegativeDuration('ttlMs (dynamic)', resolvedTtlMs);

      if (resolvedTtlMs === 0) {
        return { value, cacheWriteCompleted: false, cacheWriteError: false };
      }

      const expiry = Date.now() + resolvedTtlMs;
      const envelope: ShieldEnvelope<T> = {
        value,
        deltaMs,
        expiry,
        staleExpiry: expiry + options.staleTtlMs,
      };

      if (loadState.purgeEpoch !== capturedEpoch) {
        return { value, cacheWriteCompleted: false, cacheWriteError: false };
      }

      loadState.writeSeq += 1;

      try {
        await this.cache.set(key, envelope, resolvedTtlMs + options.staleTtlMs);
        return { value, cacheWriteCompleted: true, cacheWriteError: false };
      } catch (error) {
        if (options.onCacheError === undefined) {
          throw error;
        }
        await this.reportCacheError(error, 'set', key, options.onCacheError);
        return { value, cacheWriteCompleted: false, cacheWriteError: true };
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
   *
   * @param key - Cache key to mark stale while preserving its `staleExpiry` window.
   * @param options - Optional `{ onCacheError }` hook to fail open on cache adapter errors.
   * @throws Propagates adapter errors when `options?.onCacheError` is not provided.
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
  ): { initiated: boolean; promise?: Promise<LoadOutcome<T>> | undefined } {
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
