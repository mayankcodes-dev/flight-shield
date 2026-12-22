export { BatchFlight } from './batch.js';
export type { BatchOptions } from './batch.js';
export { createRedisAdapter } from './redis.js';
export type {
  IORedisClientLike,
  NodeRedisClientLike,
  RedisAdapterOptions,
  RedisClientLike,
  UpstashRedisClientLike,
} from './redis.js';
export { serializeKey } from './serializer.js';
export { MemoryCacheAdapter, StampedeShield } from './shield.js';
export { TieredCacheAdapter } from './tiered.js';
export type { TieredCacheAdapterOptions, TieredCircuitBreakerOptions } from './tiered.js';
export {
  defaultSingleFlight,
  singleFlight,
  SingleFlight,
} from './singleflight.js';
export type { FlightOptions, FlightResult, SingleFlightStats } from './singleflight.js';
export type {
  CacheAdapter,
  CacheHitStatus,
  CacheOperation,
  EvictionPolicy,
  MemoryCacheAdapterOptions,
  ShieldEnvelope,
  ShieldOptions,
  ShieldResult,
  ShieldStats,
} from './shield.js';

/** Package identifier constant (`'flight-shield'`). */
export const flightShield = 'flight-shield';
