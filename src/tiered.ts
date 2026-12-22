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
  /** Per-key count of `get()` calls currently awaiting `l2`; entries exist only while a read is in flight. */
  private readonly readsInFlight = new Map<string, number>();
  /** Per-key mutation counter used to detect `set()`/`delete()` racing an in-flight L2 read. */
  private readonly mutationEpochs = new Map<string, number>();

  constructor(options: TieredCacheAdapterOptions<T>) {
    validateNonNegativeDuration('l1TtlCapMs', options.l1TtlCapMs);
    this.l1 = options.l1;
    this.l2 = options.l2;
    this.l1TtlCapMs = options.l1TtlCapMs ?? Number.POSITIVE_INFINITY;
    this.onL2Error = options.onL2Error;
  }

  async get(key: string): Promise<ShieldEnvelope<T> | undefined> {
    const l1Hit = await this.l1.get(key);
    if (l1Hit !== null && l1Hit !== undefined) {
      return l1Hit;
    }

    const epochAtStart = this.beginRead(key);

    try {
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
    this.markMutated(key);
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
