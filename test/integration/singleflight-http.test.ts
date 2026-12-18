import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serializeKey, SingleFlight } from '../../src/index.js';

describe('integration: SingleFlight + serializeKey + real HTTP upstream', () => {
  let server: Server;
  let baseUrl: string;
  let hitCounts = new Map<string, number>();
  let abortedUpstreamRequests = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const rawDelay = url.searchParams.get('delayMs');
      const delayMs =
        rawDelay === '500' ? 500 : rawDelay === '40' ? 40 : rawDelay === '25' ? 25 : 20;
      const key = url.pathname;
      hitCounts.set(key, (hitCounts.get(key) ?? 0) + 1);

      let completed = false;
      const timer = setTimeout(() => {
        completed = true;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            path: key,
            tags: ['a', 'b'],
            hitNumber: hitCounts.get(key),
          }),
        );
      }, delayMs);

      req.on('close', () => {
        if (!completed) {
          abortedUpstreamRequests += 1;
          clearTimeout(timer);
        }
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('coalesces concurrent HTTP fetches keyed by serializeKey and isolates JSON clones', async () => {
    hitCounts.clear();
    const sf = new SingleFlight();

    const makeKey = (params: Record<string, unknown>) => `http:${serializeKey(params)}`;
    const calls = Array.from({ length: 25 }, (_, index) => {
      // Vary property insertion order to prove serializeKey canonicalizes request keys
      const params =
        index % 2 === 0
          ? { id: 42, filters: new Set(['active', 'verified']) }
          : { filters: new Set(['verified', 'active']), id: 42 };

      return sf.doWithMeta(
        makeKey(params),
        async (signal) => {
          const response = await fetch(`${baseUrl}/items/42?delayMs=25`, { signal });
          return response.json() as Promise<{ path: string; tags: string[]; hitNumber: number }>;
        },
        { clone: true },
      );
    });

    const results = await Promise.all(calls);
    expect(hitCounts.get('/items/42')).toBe(1);
    expect(results.every((r) => r.shared && r.coalescedCount === 25)).toBe(true);

    // Mutate caller 0's parsed JSON — must not leak to caller 1
    results[0]!.value.tags.push('mutated');
    expect(results[1]!.value.tags).toEqual(['a', 'b']);
  });

  it('cancels the upstream HTTP socket on timeoutMs and keeps remaining callers alive when one caller disconnects', async () => {
    hitCounts.clear();
    abortedUpstreamRequests = 0;
    const sf = new SingleFlight();

    // 1. Upstream timeout aborts fetch() socket
    await expect(
      sf.do(
        'slow-http',
        async (signal) => {
          const response = await fetch(`${baseUrl}/slow?delayMs=500`, { signal });
          return response.json();
        },
        { timeoutMs: 30 },
      ),
    ).rejects.toMatchObject({ name: 'TimeoutError' });

    await new Promise((r) => setTimeout(r, 30));
    expect(hitCounts.get('/slow')).toBe(1);
    expect(abortedUpstreamRequests).toBe(1);

    // 2. Per-caller AbortSignal aborts only the disconnected client
    const disconnectedClient = new AbortController();
    const healthyClient = new AbortController();

    const pDisconnected = sf.do(
      'shared-http',
      (signal) => fetch(`${baseUrl}/shared?delayMs=40`, { signal }).then((r) => r.json()),
      { signal: disconnectedClient.signal },
    );
    const pHealthy = sf.do(
      'shared-http',
      (signal) => fetch(`${baseUrl}/shared?delayMs=40`, { signal }).then((r) => r.json()),
      { signal: healthyClient.signal },
    );

    disconnectedClient.abort(new Error('client dropped connection'));
    await expect(pDisconnected).rejects.toThrow('client dropped connection');
    await expect(pHealthy).resolves.toMatchObject({ path: '/shared', hitNumber: 1 });
  });

  it('deduplicates wrapped service methods against the real HTTP server', async () => {
    hitCounts.clear();
    const sf = new SingleFlight();

    class CatalogClient {
      constructor(private readonly endpoint: string) {}

      fetchProduct = sf.wrap(
        async (id: string) => {
          const res = await fetch(`${this.endpoint}/catalog/${id}?delayMs=20`);
          return res.json() as Promise<{ path: string; hitNumber: number }>;
        },
        { clone: true },
      );
    }

    const client = new CatalogClient(baseUrl);
    const [a, b, c] = await Promise.all([
      client.fetchProduct('sku-9'),
      client.fetchProduct('sku-9'),
      client.fetchProduct('sku-9'),
    ]);

    expect(hitCounts.get('/catalog/sku-9')).toBe(1);
    expect([a.hitNumber, b.hitNumber, c.hitNumber]).toEqual([1, 1, 1]);
  });
});
