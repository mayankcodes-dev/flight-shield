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
  l1TtlCapMs?: number;
  /**
   * Optional hook invoked when `l2.get`, `l2.set`, or `l2.delete` throws or rejects,
   * allowing graceful L1-only operation during external store outages.
   */
  onL2Error?: (
    error: unknown,
    operation: CacheOperation,
    key: string,
  ) => void | Promise<void>;
}

/**
 * Composable two-tier `CacheAdapter<T>` combining a fast L1 cache with a shared L2 cache.
 *
 * - `get(key)`: checks L1 first; on L1 miss queries L2 and backfills L1 without extending expired TTLs.
 * - `set(key, envelope, pxMs)`: writes L1 (optionally capped by `l1TtlCapMs`) and L2 (`pxMs`).
 * - `delete(key)`: deletes from both L1 and L2 so `softPurge()` and invalidations stay consistent.
 */
export class TieredCacheAdapter<T> implements CacheAdapter<T> {
  readonly l1: CacheAdapter<T>;
  readonly l2: CacheAdapter<T>;
  readonly l1TtlCapMs: number;
  private readonly onL2Error?: TieredCacheAdapterOptions<T>['onL2Error'];

  constructor(options: TieredCacheAdapterOptions<T>) {
    validateNonNegativeDuration('l1TtlCapMs', options.l1TtlCapMs);
    this.l1 = options.l1;
    this.l2 = options.l2;
    this.l1TtlCapMs = options.l1TtlCapMs ?? Number.POSITIVE_INFINITY;
    this.onL2Error = options.onL2Error;
  }

  get(key: string): ShieldEnvelope<T> | undefined | Promise<ShieldEnvelope<T> | undefined> {
    let l1Result: ShieldEnvelope<T> | null | undefined | Promise<ShieldEnvelope<T> | null | undefined>;
    try {
      l1Result = this.l1.get(key);
    } catch (error) {
      return Promise.reject(error);
    }

    // Synchronous L1 hit avoids Promise allocation and an extra microtask hop.
    if (
      l1Result === null ||
      (typeof l1Result !== 'object' && typeof l1Result !== 'function') ||
      typeof (l1Result as PromiseLike<unknown>).then !== 'function'
    ) {
      if (l1Result !== null && l1Result !== undefined) {
        return l1Result as ShieldEnvelope<T>;
      }
      return this.getFromL2(key);
    }

    return this.getAfterAsyncL1(key, l1Result as Promise<ShieldEnvelope<T> | null | undefined>);
  }

  private async getAfterAsyncL1(
    key: string,
    pendingL1: Promise<ShieldEnvelope<T> | null | undefined>,
  ): Promise<ShieldEnvelope<T> | undefined> {
    const l1Hit = await pendingL1;
    if (l1Hit !== null && l1Hit !== undefined) {
      return l1Hit;
    }
    return this.getFromL2(key);
  }

  private async getFromL2(key: string): Promise<ShieldEnvelope<T> | undefined> {
    let l2Hit: ShieldEnvelope<T> | null | undefined;
    try {
      l2Hit = await this.l2.get(key);
    } catch (error) {
      if (this.onL2Error === undefined) {
        throw error;
      }
      await this.reportL2Error(error, 'get', key);
      return undefined;
    }

    if (l2Hit === null || l2Hit === undefined) {
      return undefined;
    }

    const remainingStaleMs = l2Hit.staleExpiry - Date.now();
    const backfillPxMs = Math.min(remainingStaleMs, this.l1TtlCapMs);
    if (remainingStaleMs > 0 && backfillPxMs > 0) {
      try {
        await this.l1.set(key, l2Hit, backfillPxMs);
      } catch {
        // A failed L1 backfill is a cache miss for the next read; it must not discard a valid L2 hit.
      }
    }

    return l2Hit;
  }

  async set(key: string, envelope: ShieldEnvelope<T>, pxMs: number): Promise<void> {
    validateNonNegativeDuration('pxMs', pxMs);

    if (pxMs === 0) {
      await this.delete(key);
      return;
    }

    const l1PxMs = Math.min(pxMs, this.l1TtlCapMs);
    if (l1PxMs > 0) {
      await this.l1.set(key, envelope, l1PxMs);
    }

    try {
      await this.l2.set(key, envelope, pxMs);
    } catch (error) {
      if (this.onL2Error === undefined) {
        throw error;
      }
      await this.reportL2Error(error, 'set', key);
    }
  }

  async delete(key: string): Promise<void> {
    await this.l1.delete(key);

    try {
      await this.l2.delete(key);
    } catch (error) {
      if (this.onL2Error === undefined) {
        throw error;
      }
      await this.reportL2Error(error, 'delete', key);
    }
  }

  private async reportL2Error(
    error: unknown,
    operation: CacheOperation,
    key: string,
  ): Promise<void> {
    const handler = this.onL2Error;
    if (handler === undefined) {
      return;
    }
    try {
      await handler(error, operation, key);
    } catch {
      // L2 error hooks must never crash callers or become unhandled rejections.
    }
  }
}
