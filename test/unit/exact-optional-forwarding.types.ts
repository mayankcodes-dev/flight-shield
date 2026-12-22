// Type-only checks: forward `T | undefined` values into public optional properties.
// Under exactOptionalPropertyTypes these only compile if every forwarded optional
// property is declared as `prop?: X | undefined`. Not a Vitest file (no .test. suffix).
import type { IncomingMessage } from 'node:http';
import type { FastifyReplyLike, FastifyRequestLike } from '../../src/http.js';
import type { FlightOptions, SingleFlight } from '../../src/singleflight.js';
import type { RedisAdapterOptions, IORedisClientLike, NodeRedisClientLike, UpstashRedisClientLike } from '../../src/redis.js';
import type { TieredCacheAdapterOptions, TieredCircuitBreakerOptions } from '../../src/tiered.js';

declare const maybeString: string | undefined;
declare const maybeNumber: number | undefined;
declare const maybeBoolean: boolean | undefined;
declare const maybeMode: RedisAdapterOptions<string>['mode'] | undefined;
declare const maybeSerialize: RedisAdapterOptions<string>['serialize'] | undefined;
declare const maybeDeserialize: RedisAdapterOptions<string>['deserialize'] | undefined;
declare const maybeOnL2Error: TieredCacheAdapterOptions<string>['onL2Error'] | undefined;
declare const maybeKeyFn: ((...args: [string]) => string) | undefined;
declare const maybeIncoming: IncomingMessage | undefined;

export const redisOptions: RedisAdapterOptions<string> = {
  prefix: maybeString,
  mode: maybeMode,
  serialize: maybeSerialize,
  deserialize: maybeDeserialize,
};

export const ioredisLike = (client: { status?: string | undefined }): IORedisClientLike =>
  ({ ...client } as IORedisClientLike);

export const nodeRedisSet = (client: NodeRedisClientLike, px: number | undefined): Promise<unknown> =>
  client.set('k', 'v', { PX: px });

export const upstashSet = (client: UpstashRedisClientLike, px: number | undefined): Promise<unknown> =>
  client.set('k', 'v', { px });

export const tieredOptions = (
  l1: TieredCacheAdapterOptions<string>['l1'],
  l2: TieredCacheAdapterOptions<string>['l2'],
): TieredCacheAdapterOptions<string> => ({
  l1,
  l2,
  l1TtlCapMs: maybeNumber,
  onL2Error: maybeOnL2Error,
  circuitBreaker: undefined as TieredCircuitBreakerOptions | undefined,
});

export const breakerOptions = (
  failureThreshold: number | undefined,
  cooldownMs: number | undefined,
): TieredCircuitBreakerOptions => ({ failureThreshold, cooldownMs });

export const flightOptions = (
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): FlightOptions<string> => ({ timeoutMs, signal, clone: maybeBoolean });

export const wrapOptions = (sf: SingleFlight): ((id: string) => Promise<string>) =>
  sf.wrap<[string], string>(async (id) => id, { keyFn: maybeKeyFn });

export const fastifyRequest = (raw: FastifyRequestLike['raw'] | undefined): FastifyRequestLike => ({
  method: maybeString,
  url: maybeString,
  raw,
});

export const fastifyReply = (raw: FastifyReplyLike['raw'] | undefined): FastifyReplyLike => ({
  header: () => undefined,
  raw,
});

export const incomingAsFastifyRaw = (req: IncomingMessage | undefined): FastifyRequestLike => ({
  raw: req,
});
