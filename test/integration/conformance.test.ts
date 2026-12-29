import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryCacheAdapter, serializeKey, StampedeShield, type ShieldEnvelope } from '../../src/index.js';
import { defaultHttpKey } from '../../src/http.js';

function vectors<T>(name: string): T[] {
  const url = new URL(`../../spec/conformance/${name}.json`, import.meta.url);
  const rows: T[] = JSON.parse(readFileSync(url, 'utf8'));
  if (!Array.isArray(rows) || !rows.length) throw new Error(`No vectors in ${name}`);
  return rows;
}

type Input =
  | { type: 'json'; value: unknown }
  | { type: 'undefined' }
  | { type: 'number' | 'bigint' | 'date'; value: string }
  | { type: 'regexp'; source: string; flags: string }
  | { type: 'set'; value: unknown[] }
  | { type: 'map'; value: [unknown, unknown][] }
  | { type: 'self'; key: string }
  | { type: 'shared'; keys: [string, string] };

function decode(input: Input): unknown {
  switch (input.type) {
    case 'json': return input.value;
    case 'undefined': return undefined;
    case 'number': return Number(input.value);
    case 'bigint': return BigInt(input.value);
    case 'date': return new Date(input.value);
    case 'regexp': return new RegExp(input.source, input.flags);
    case 'set': return new Set(input.value);
    case 'map': return new Map(input.value);
    case 'self': {
      const root: Record<string, unknown> = {};
      root[input.key] = root;
      return root;
    }
    case 'shared': {
      const child = {};
      return { [input.keys[0]]: child, [input.keys[1]]: child };
    }
    default: throw new Error('Unknown input descriptor');
  }
}

interface Step {
  nowMs: number;
  expectedWrite: (ShieldEnvelope<string> & { pxMs: number }) | null;
}

interface Get extends Step {
  op: 'get';
  randomValue: number;
  load: string;
  result: { status: 'fresh' | 'stale' | 'miss'; value: string; revalidated: boolean };
}

interface Trace {
  id: string;
  options: { ttlMs: number; staleTtlMs: number; beta: number };
  seed?: ShieldEnvelope<string>;
  steps: (Get | (Step & { op: 'softPurge' }))[];
}

describe('polyglot conformance vectors', () => {
  afterEach(() => vi.restoreAllMocks());

  const keys = vectors<{ id: string; input: Input; expected: string }>('serialize-key');
  it.each(keys)('serializeKey: $id', ({ input, expected }) => {
    expect(serializeKey(decode(input))).toBe(expected);
  });

  const requests = vectors<{ id: string; method: string; url: string; expected: string }>('http-key');
  it.each(requests)('defaultHttpKey: $id', ({ method, url, expected }) => {
    // A Request constructor would reject or normalize raw relative request targets.
    expect(defaultHttpKey({ method, url } as Request)).toBe(expected);
  });

  it.each(vectors<Trace>('stampede-shield'))('StampedeShield: $id', async ({ options, seed, steps }) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(steps[0].nowMs);
    const random = vi.spyOn(Math, 'random');
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const cache = new MemoryCacheAdapter<string>();
    const shield = new StampedeShield(cache);
    if (seed) cache.set('key', seed, seed.staleExpiry - steps[0].nowMs);
    const writes = vi.spyOn(cache, 'set');

    for (const step of steps) {
      now.mockReturnValue(step.nowMs);
      writes.mockClear();
      if (step.op === 'softPurge') {
        await shield.softPurge('key');
      } else {
        random.mockReturnValue(step.randomValue);
        const pending: Promise<unknown>[] = [];
        const result = await shield.getOrSetWithMeta('key', async () => step.load, {
          ...options,
          waitUntil: (work) => pending.push(work),
        });
        await Promise.all(pending);
        expect(result, `read at ${step.nowMs}`).toMatchObject(step.result);
      }
      const actual = writes.mock.calls.map(([, envelope, pxMs]) => ({ ...envelope, pxMs }));
      expect(actual, `writes at ${step.nowMs}`).toEqual(step.expectedWrite ? [step.expectedWrite] : []);
    }
  });
});
