import { MemoryCacheAdapter, singleFlight, StampedeShield } from '../dist/index.js';
import { withWebShield } from '../dist/http.js';

const cache = new MemoryCacheAdapter({ maxBytes: 4096 });
const shield = new StampedeShield(cache);
let loads = 0;
let initialBytes;

const route = withWebShield(
  shield,
  async (request, env) => {
    if (++loads === 1) return new Response('v1');
    await env.GATE.fetch('https://gate.test/');
    return new Response('v1🌍');
  },
  { key: 'page', ttlMs: 60_000, staleTtlMs: 60_000, beta: 0 },
);

async function checkFlight() {
  let calls = 0;
  const load = async () => ++calls;
  const results = await Promise.all([singleFlight.do('k', load), singleFlight.do('k', load)]);
  if (calls !== 1 || results.some((value) => value !== 1)) {
    throw new Error('Concurrent callers did not share one load');
  }
}

export default {
  async fetch(request, env, ctx) {
    if (typeof Buffer !== 'undefined' || typeof process !== 'undefined') {
      throw new Error('Unexpected Node globals');
    }
    const path = new URL(request.url).pathname;
    if (path === '/purge') {
      await checkFlight();
      initialBytes = cache.byteSize;
      await shield.softPurge('page');
    }

    // Observe automatic detection without supplying a waitUntil option.
    let registrations = 0;
    const response = await route(request, env, {
      waitUntil(work) {
        registrations++;
        ctx.waitUntil(work.then(() => env.DONE.fetch('https://done.test/')));
      },
    });
    if (registrations !== (path === '/purge' ? 1 : 0)) {
      throw new Error('Unexpected waitUntil registration count: ' + registrations);
    }
    if (path === '/verify') {
      if (loads !== 2 || shield.getStats().backgroundErrors !== 0) {
        throw new Error('Expected one successful background refresh');
      }
      // Identical snapshot metadata, plus one four-byte UTF-8 character.
      if (!(initialBytes > 0) || cache.byteSize !== initialBytes + 4) {
        throw new Error('Unexpected snapshot sizes: ' + initialBytes + ' -> ' + cache.byteSize);
      }
    }
    return response;
  },
};
