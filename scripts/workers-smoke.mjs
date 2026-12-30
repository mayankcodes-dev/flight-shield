import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = resolve(rootDir, 'dist');

const modules = {
  'scripts/workers-fixture.mjs': {
    type: 'esm',
    contents: readFileSync(resolve(rootDir, 'scripts/workers-fixture.mjs'), 'utf8'),
  },
};

if (existsSync(distDir)) {
  for (const file of readdirSync(distDir)) {
    if (file.endsWith('.js')) {
      modules[`dist/${file}`] = {
        type: 'esm',
        contents: readFileSync(resolve(distDir, file), 'utf8'),
      };
    }
  }
}

assert(modules['dist/index.js'], 'Missing dist/index.js (run npm run build first)');
assert(modules['dist/http.js'], 'Missing dist/http.js (run npm run build first)');

let releaseRefresh;
let markComplete;
const gate = new Promise((resolvePromise) => { releaseRefresh = resolvePromise; });
const complete = new Promise((resolvePromise) => { markComplete = resolvePromise; });

const mf = new Miniflare({
  cf: false, // Use placeholder request metadata, even outside NODE_ENV=test.
  workers: [
    {
      config: {
        name: 'workers-smoke',
        compatibilityDate: '2026-04-01',
        compatibilityFlags: [],
        manifest: {
          mainModule: 'scripts/workers-fixture.mjs',
          modulesRoot: rootDir,
          modules,
        },
        env: {
          GATE: {
            type: 'fetcher',
            async handler() {
              await gate;
              return new Response(null);
            },
          },
          DONE: {
            type: 'fetcher',
            handler() {
              markComplete();
              return new Response(null);
            },
          },
        },
      },
    },
  ],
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
