import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';

let releaseRefresh;
let markComplete;
const gate = new Promise((resolve) => { releaseRefresh = resolve; });
const complete = new Promise((resolve) => { markComplete = resolve; });

const mf = new Miniflare({
  compatibilityDate: '2026-04-01',
  compatibilityFlags: [],
  cf: false, // Use placeholder request metadata, even outside NODE_ENV=test.
  modules: true,
  modulesRules: [{ type: 'ESModule', include: ['**/*.js'] }],
  scriptPath: 'scripts/workers-fixture.mjs',
  serviceBindings: {
    async GATE() {
      await gate;
      return new Response(null);
    },
    DONE() {
      markComplete();
      return new Response(null);
    },
  },
});

async function check(path, status, body) {
  const response = await mf.dispatchFetch('https://smoke.test/' + path);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.equal(response.headers.get('X-Cache'), status);
  assert.equal(text, body);
}

async function run() {
  await check('', 'MISS', 'v1');
  await check('', 'FRESH', 'v1');
  await check('purge', 'STALE', 'v1');
  // Only unblock the loader once the stale response has been consumed.
  releaseRefresh();
  await complete;
  await check('verify', 'FRESH', 'v1🌍');
}

let timer;
try {
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Workers smoke timed out')), 15_000);
  });
  await Promise.race([run(), timeout]);
  console.log('Workers smoke passed');
} finally {
  clearTimeout(timer);
  releaseRefresh();
  await mf.dispose();
}
