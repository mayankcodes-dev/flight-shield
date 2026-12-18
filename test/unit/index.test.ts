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
  type NodeRedisClientLike,
  type RedisAdapterOptions,
  type RedisClientLike,
  serializeKey,
  type ShieldEnvelope,
  type ShieldOptions,
  type ShieldResult,
  SingleFlight,
  singleFlight,
  StampedeShield,
  type UpstashRedisClientLike,
} from '../../src/index.js';

describe('public index barrel', () => {
  it('exports all runtime primitives and helpers', () => {
    expect(flightShield).toBe('flight-shield');
    expect(typeof serializeKey).toBe('function');
    expect(typeof createRedisAdapter).toBe('function');
    expect(typeof BatchFlight).toBe('function');
    expect(typeof MemoryCacheAdapter).toBe('function');
    expect(typeof StampedeShield).toBe('function');
    expect(typeof SingleFlight).toBe('function');
    expect(singleFlight).toBe(defaultSingleFlight);
    expect(singleFlight).toBeInstanceOf(SingleFlight);
  });

  it('exports complete TypeScript contracts', () => {
    expectTypeOf<FlightOptions<string>>().toExtend<{ timeoutMs?: number }>();
    expectTypeOf<FlightResult<number>>().toExtend<{ value: number; shared: boolean; coalescedCount: number }>();
    expectTypeOf<CacheOperation>().toEqualTypeOf<'get' | 'set' | 'delete'>();
    expectTypeOf<CacheHitStatus>().toEqualTypeOf<'fresh' | 'stale' | 'miss'>();
    expectTypeOf<ShieldEnvelope<string>>().toExtend<{ value: string; deltaMs: number; expiry: number; staleExpiry: number }>();
    expectTypeOf<ShieldResult<string>>().toExtend<{ status: CacheHitStatus; cacheError: boolean }>();
    expectTypeOf<ShieldOptions<string>>().toExtend<FlightOptions<string>>();
    expectTypeOf<BatchOptions<number>>().toExtend<{ maxBatchSize?: number }>();
    expectTypeOf<RedisAdapterOptions<string>>().toExtend<{ prefix?: string }>();
    expectTypeOf<CacheAdapter<string>>().toBeObject();
    expectTypeOf<NodeRedisClientLike>().toExtend<RedisClientLike>();
    expectTypeOf<IORedisClientLike>().toExtend<RedisClientLike>();
    expectTypeOf<UpstashRedisClientLike>().toExtend<RedisClientLike>();
  });
});
