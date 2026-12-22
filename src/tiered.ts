import type { CacheAdapter, CacheOperation, ShieldEnvelope } from './shield.js';
import { validateNonNegativeDuration } from './utils.js';

/**
 * Configuration options for `TieredCacheAdapter`.
 */
export interface TieredCacheAdapterOptions<T> {
  /** Fast, typically process-local L1 cache checked before `l2` (e.g. `MemoryCacheAdapter`). */
  l1: CacheAdapter<T>;
  /** Shared external L2 cache (e.g. `createRedisAdapter(redis)`). */
  l2: CacheAdapter<T>;
  /**
   * Optional ceiling (ms) when writing or backfilling entries into `l1`.
   * Defaults to the remaining `staleExpiry - Date.now()` (on `get`) or full `pxMs` (on `set`).
   * In multi-instance deployments, sibling pods keep their L1 copy up to `l1TtlCapMs` after another pod calls `softPurge()`.
   * Set to `0` to disable L1 storage temporarily.
   */
  l1TtlCapMs?: number | undefined;
  /**
   * Optional hook invoked when `l2.get`, `l2.set`, or `l2.delete` throws or rejects,
   * allowing graceful L1-only operation during external store outages.
   */
  onL2Error?:
    | ((error: unknown, operation: CacheOperation, key: string) => void | Promise<void>)
    | undefined;
  /**
   * Optional fail-fast circuit breaker for L2 outages (inspired by Dean & Barroso,
   * "The Tail at Scale", CACM 2013). After `failureThreshold` consecutive L2
   * errors, L2 calls are skipped for `cooldownMs` before a single half-open probe.
   */
  circuitBreaker?: TieredCircuitBreakerOptions | undefined;
}

/** Configuration for the optional fail-fast L2 circuit breaker on `TieredCacheAdapter`. */
export interface TieredCircuitBreakerOptions {
  /** Consecutive L2 failures required to open the circuit. @default 3 */
  failureThreshold?: number | undefined;
  /** Milliseconds to fail fast to L1-only before sending a half-open L2 probe. @default 5_000 */
  cooldownMs?: number | undefined;
}

function isThenable<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<T>).then === 'function'
  );
}

/**
 * Composable two-tier `CacheAdapter<T>` combining a fast L1 cache with a shared L2 cache.
 *
 * - `get(key)`: checks L1 synchronously when possible; on L1 miss queries L2 and backfills L1 without extending expired TTLs.
 * - `set(key, envelope, pxMs)`: writes L1 (optionally capped by `l1TtlCapMs`) and L2 (`pxMs`).
 * - `delete(key)`: deletes from both L1 and L2 so `softPurge()` and invalidations stay consistent.
 */
export class TieredCacheAdapter<T> implements CacheAdapter<T> {
  /** Fast, typically process-local L1 cache tier checked before `l2`. */
  readonly l1: CacheAdapter<T>;
  /** Shared external L2 cache tier queried on L1 misses. */
  readonly l2: CacheAdapter<T>;
  /**
   * Upper bound (ms) for L1 writes and backfills (`Infinity` when uncapped).
   * @default Infinity
   */
  readonly l1TtlCapMs: number;
  private readonly onL2Error?: TieredCacheAdapterOptions<T>['onL2Error'];
  private readonly breakerThreshold: number;
  private readonly breakerCooldownMs: number;
  private consecutiveL2Failures = 0;
  private circuitOpenUntil = 0;
  private halfOpenProbeInFlight = false;
  /** Per-key count of `get()` calls currently awaiting `l2`; entries exist only while a read is in flight. */
  private readonly readsInFlight = new Map<string, number>();
  /** Per-key mutation counter used to detect `set()`/`delete()` racing an in-flight L2 read. */
  private readonly mutationEpochs = new Map<string, number>();

  /**
   * Creates a two-tier cache adapter combining `l1` and `l2`.
   *
   * @param options - Tiered cache configuration including `l1`, `l2`, optional
   *   `l1TtlCapMs`, `onL2Error`, and `circuitBreaker`.
   * @throws {RangeError} If `l1TtlCapMs` or `circuitBreaker.cooldownMs` is
   *   negative/non-finite, or if `circuitBreaker.failureThreshold` is not a
   *   positive safe integer.
   */
  constructor(options: TieredCacheAdapterOptions<T>) {
    validateNonNegativeDuration('l1TtlCapMs', options.l1TtlCapMs);
    const cb = options.circuitBreaker;
    const threshold = cb === undefined ? 0 : cb.failureThreshold ?? 3;
    const cooldownMs = cb === undefined ? 0 : cb.cooldownMs ?? 5_000;
    if (cb !== undefined && (!Number.isSafeInteger(threshold) || threshold < 1)) {
      throw new RangeError('circuitBreaker.failureThreshold must be a positive safe integer');
    }
    validateNonNegativeDuration('circuitBreaker.cooldownMs', cb?.cooldownMs);

    this.l1 = options.l1;
    this.l2 = options.l2;
    this.l1TtlCapMs = options.l1TtlCapMs ?? Number.POSITIVE_INFINITY;
    this.onL2Error = options.onL2Error;
    this.breakerThreshold = threshold;
    this.breakerCooldownMs = cooldownMs;
  }

  /** Whether the optional L2 circuit breaker is currently open (failing fast to L1). */
  get isL2CircuitOpen(): boolean {
    return this.breakerThreshold > 0 && Date.now() < this.circuitOpenUntil;
  }

  private tryEnterL2(): boolean {
    if (this.breakerThreshold === 0) {
      return true;
    }
    const now = Date.now();
    if (now < this.circuitOpenUntil) {
      return false;
    }
    if (this.consecutiveL2Failures >= this.breakerThreshold) {
      if (this.halfOpenProbeInFlight) {
        return false;
      }
      this.halfOpenProbeInFlight = true;
    }
    return true;
  }

  private recordL2Success(): void {
    this.consecutiveL2Failures = 0;
    this.circuitOpenUntil = 0;
    this.halfOpenProbeInFlight = false;
  }

  private recordL2Failure(): void {
    if (this.breakerThreshold === 0) {
      return;
    }
    this.halfOpenProbeInFlight = false;
    this.consecutiveL2Failures += 1;
    if (this.consecutiveL2Failures >= this.breakerThreshold) {
      this.circuitOpenUntil = Date.now() + this.breakerCooldownMs;
    }
  }

  /**
   * Reads `key` from L1 (synchronously when L1 is synchronous) and falls back
   * to L2 on a miss, backfilling L1 up to `min(staleExpiry - Date.now(), l1TtlCapMs)`.
   *
   * @param key - Cache key to look up.
   * @returns The stored envelope (synchronously on a sync L1 hit), or `undefined` on a miss.
   */
  get(key: string): ShieldEnvelope<T> | undefined | Promise<ShieldEnvelope<T> | undefined> {
    let l1Result: ShieldEnvelope<T> | null | undefined | Promise<ShieldEnvelope<T> | null | undefined>;
    try {
      l1Result = this.l1.get(key);
    } catch (error) {
      return Promise.reject(error);
    }

    // Synchronous L1 hit avoids Promise allocation and an extra microtask hop.
    if (!isThenable(l1Result)) {
      if (l1Result !== null && l1Result !== undefined) {
        return l1Result;
      }
      return this.getFromL2(key);
    }

    return this.getAfterAsyncL1(key, l1Result);
  }

  private async getAfterAsyncL1(
    key: string,
    pendingL1: PromiseLike<ShieldEnvelope<T> | null | undefined>,
  ): Promise<ShieldEnvelope<T> | undefined> {
    const l1Hit = await pendingL1;
    if (l1Hit !== null && l1Hit !== undefined) {
      return l1Hit;
    }
    return this.getFromL2(key);
  }

  private async getFromL2(key: string): Promise<ShieldEnvelope<T> | undefined> {
    if (!this.tryEnterL2()) {
      return undefined;
    }

    const epochAtStart = this.beginRead(key);

    try {
      let l2Hit: ShieldEnvelope<T> | null | undefined;
      try {
        l2Hit = await this.l2.get(key);
        this.recordL2Success();
      } catch (error) {
        this.recordL2Failure();
        if (this.onL2Error === undefined) {
          throw error;
        }
        await this.reportL2Error(error, 'get', key, this.onL2Error);
        return undefined;
      }

      if (l2Hit === null || l2Hit === undefined) {
        return undefined;
      }

      // A set()/delete() that ran while the L2 read was pending makes this
      // envelope stale: writing it into L1 would overwrite fresher state or
      // resurrect a deleted entry.
      if (this.epochChanged(key, epochAtStart)) {
        return l2Hit;
      }

      const remainingStaleMs = l2Hit.staleExpiry - Date.now();
      const backfillPxMs = Math.min(remainingStaleMs, this.l1TtlCapMs);
      if (remainingStaleMs > 0 && backfillPxMs > 0) {
        try {
          await this.l1.set(key, l2Hit, backfillPxMs);
        } catch {
          // Backfill is best-effort: a failing L1 write must not discard a healthy L2 hit.
        }
      }

      return l2Hit;
    } finally {
      this.endRead(key);
    }
  }

  /** Registers an in-flight L2 read and returns the mutation epoch it must be compared against. */
  private beginRead(key: string): number {
    this.readsInFlight.set(key, (this.readsInFlight.get(key) ?? 0) + 1);
    return this.mutationEpochs.get(key) ?? 0;
  }

  /**
   * Unregisters an in-flight read. The epoch entry is dropped with the last
   * reader, so tracking stays bounded by concurrent reads rather than by keys.
   */
  private endRead(key: string): void {
    /* v8 ignore next -- invariant guard: every endRead pairs with beginRead in try/finally */
    const remaining = (this.readsInFlight.get(key) ?? 1) - 1;
    if (remaining > 0) {
      this.readsInFlight.set(key, remaining);
      return;
    }
    this.readsInFlight.delete(key);
    this.mutationEpochs.delete(key);
  }

  private epochChanged(key: string, epochAtStart: number): boolean {
    const current = this.mutationEpochs.get(key);
    return current !== undefined && current !== epochAtStart;
  }

  private markMutated(key: string): void {
    // Without an in-flight read there is nothing to invalidate, so no entry is
    // created and the map cannot grow with write-only traffic.
    if (this.readsInFlight.has(key)) {
      this.mutationEpochs.set(key, (this.mutationEpochs.get(key) ?? 0) + 1);
    }
  }

  /**
   * Writes `envelope` into L1 (capped at `l1TtlCapMs`) and L2 (full `pxMs`).
   *
   * @param key - Cache key to write.
   * @param envelope - Shield metadata and cached payload.
   * @param pxMs - Hard storage lifetime in milliseconds (`0` delegates to `delete(key)`).
   * @throws {RangeError} If `pxMs` is negative or non-finite.
   */
  async set(key: string, envelope: ShieldEnvelope<T>, pxMs: number): Promise<void> {
    validateNonNegativeDuration('pxMs', pxMs);
    this.markMutated(key);

    if (pxMs === 0) {
      await this.delete(key);
      return;
    }

    const l1PxMs = Math.min(pxMs, this.l1TtlCapMs);
    if (l1PxMs > 0) {
      await this.l1.set(key, envelope, l1PxMs);
    }

    if (this.tryEnterL2()) {
      try {
        await this.l2.set(key, envelope, pxMs);
        this.recordL2Success();
      } catch (error) {
        this.recordL2Failure();
        if (this.onL2Error === undefined) {
          throw error;
        }
        await this.reportL2Error(error, 'set', key, this.onL2Error);
      }
    }
  }

  /**
   * Deletes `key` from both L1 and L2, respecting the optional L2 circuit
   * breaker and `onL2Error` fail-open hook.
   *
   * @param key - Cache key to remove from both tiers.
   */
  async delete(key: string): Promise<void> {
    this.markMutated(key);
    await this.l1.delete(key);

    if (this.tryEnterL2()) {
      try {
        await this.l2.delete(key);
        this.recordL2Success();
      } catch (error) {
        this.recordL2Failure();
        if (this.onL2Error === undefined) {
          throw error;
        }
        await this.reportL2Error(error, 'delete', key, this.onL2Error);
      }
    }
  }

  private async reportL2Error(
    error: unknown,
    operation: CacheOperation,
    key: string,
    handler: NonNullable<TieredCacheAdapterOptions<T>['onL2Error']>,
  ): Promise<void> {
    try {
      await handler(error, operation, key);
    } catch {
      // L2 error hooks must never crash callers or become unhandled rejections.
    }
  }
}
