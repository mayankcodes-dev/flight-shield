import {
  createRedisAdapter,
  MemoryCacheAdapter,
  StampedeShield,
  TieredCacheAdapter,
} from 'flight-shield';

const l1 = new MemoryCacheAdapter({ maxEntries: 500, maxBytes: 64 * 1024 });
const redisBacking = new Map();
const l2 = createRedisAdapter(
  {
    async get(k) { return redisBacking.get(k) ?? null; },
    async set(k, v) { redisBacking.set(k, v); return 'OK'; },
    async del(k) { return redisBacking.delete(k) ? 1 : 0; },
  },
  { prefix: 'tiered:' },
);

const shield = new StampedeShield(
  new TieredCacheAdapter({
    l1,
    l2,
    l1TtlCapMs: 10_000,
    onL2Error: (err, op, key) => console.warn(`L2 ${op} error (${key}):`, err),
  }),
);

let version = 1;
const load = async () => {
  await new Promise((r) => setTimeout(r, 10));
  return { version, payload: 'x'.repeat(128) };
};

// Cold miss populates L1 + L2
console.log('1. Cold miss:', await shield.getOrSetWithMeta('cfg', load, { ttlMs: 5_000, staleTtlMs: 30_000, beta: 0 }));

// Hot L1 hit skips L2 entirely
console.log('2. L1 fresh hit:', await shield.getOrSetWithMeta('cfg', load, { ttlMs: 5_000, staleTtlMs: 30_000, beta: 0 }));

// Soft purge + softTimeoutMs waits up to 100ms for fresh value (succeeds in ~10ms)
version = 2;
await shield.softPurge('cfg');
console.log('3. softTimeoutMs fresh:', await shield.getOrSetWithMeta('cfg', load, { ttlMs: 5_000, staleTtlMs: 30_000, softTimeoutMs: 100 }));

console.log('4. MemoryCache byteSize:', l1.byteSize, 'bytes / maxBytes:', l1.maxBytes);
console.log('5. Shield stats:', shield.getStats());
