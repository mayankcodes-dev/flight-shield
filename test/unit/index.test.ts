import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  BatchFlight,
  type BatchOptions,
  type CacheAdapter,
  type CacheHitStatus,
  type CacheOperation,
  createRedisAdapter,
  defaultSingleFlight,
  type FlightOptions,
  type FlightResult,
  flightShield,
  type IORedisClientLike,
  MemoryCacheAdapter,
  type MemoryCacheAdapterOptions,
  type NodeRedisClientLike,
  type RedisAdapterOptions,
  type RedisClientLike,
  serializeKey,
  type ShieldEnvelope,
  type ShieldOptions,
  type ShieldResult,
  type ShieldStats,
  SingleFlight,
  singleFlight,
  type SingleFlightStats,
  StampedeShield,
  TieredCacheAdapter,
  type TieredCacheAdapterOptions,
  type UpstashRedisClientLike,
} from '../../src/index.js';

describe('public index barrel', () => {
  it('exports all runtime primitives and helpers', () => {
    expect(flightShield).toBe('flight-shield');
    expect(typeof serializeKey).toBe('function');
    expect(typeof createRedisAdapter).toBe('function');
    expect(typeof BatchFlight).toBe('function');
    expect(typeof MemoryCacheAdapter).toBe('function');
    expect(typeof TieredCacheAdapter).toBe('function');
    expect(typeof StampedeShield).toBe('function');
    expect(typeof SingleFlight).toBe('function');
    expect(singleFlight).toBe(defaultSingleFlight);
    expect(singleFlight).toBeInstanceOf(SingleFlight);
  });

  it('exports complete TypeScript contracts', () => {
    expectTypeOf<FlightOptions<string>>().toExtend<{ timeoutMs?: number | undefined }>();
    expectTypeOf<FlightResult<number>>().toExtend<{ value: number; shared: boolean; coalescedCount: number }>();
    expectTypeOf<SingleFlightStats>().toExtend<{ totalCalls: number; executedFlights: number; coalescedCalls: number; errors: number }>();
    expectTypeOf<CacheOperation>().toEqualTypeOf<'get' | 'set' | 'delete'>();
    expectTypeOf<CacheHitStatus>().toEqualTypeOf<'fresh' | 'stale' | 'miss'>();
    expectTypeOf<ShieldEnvelope<string>>().toExtend<{ value: string; deltaMs: number; expiry: number; staleExpiry: number }>();
    expectTypeOf<ShieldResult<string>>().toExtend<{ status: CacheHitStatus; cacheError: boolean }>();
    expectTypeOf<ShieldStats>().toExtend<{ freshHits: number; staleHits: number; misses: number; hitRatio: number }>();
    expectTypeOf<ShieldOptions<string>>().toExtend<FlightOptions<string>>();
    expectTypeOf<MemoryCacheAdapterOptions<string>>().toExtend<{ maxEntries?: number | undefined; maxBytes?: number | undefined }>();
    expectTypeOf<TieredCacheAdapterOptions<string>>().toExtend<{ l1: CacheAdapter<string>; l2: CacheAdapter<string> }>();
    expectTypeOf<BatchOptions<number>>().toExtend<{ maxBatchSize?: number | undefined }>();
    expectTypeOf<RedisAdapterOptions<string>>().toExtend<{ prefix?: string | undefined }>();
    expectTypeOf<CacheAdapter<string>>().toBeObject();
    expectTypeOf<NodeRedisClientLike>().toExtend<RedisClientLike>();
    expectTypeOf<IORedisClientLike>().toExtend<RedisClientLike>();
    expectTypeOf<UpstashRedisClientLike>().toExtend<RedisClientLike>();
  });
});
