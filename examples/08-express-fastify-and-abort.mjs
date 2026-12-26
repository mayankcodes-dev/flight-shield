import { createServer } from 'node:http';
import { MemoryCacheAdapter, StampedeShield } from 'flight-shield';
import { createHttpShield } from 'flight-shield/http';

// One shield and one set of HTTP defaults shared by the Express and Fastify routes.
const shield = new StampedeShield(new MemoryCacheAdapter());
const http = createHttpShield(shield, {
  headerName: 'X-Route-Cache',
  debugHeaders: true,
  ttlMs: 30_000,
  beta: 0,
});

const loadCalls = new Map();
let slowLoaderAborted = false;

function createGate() {
  let release;
  let markStarted;
  const promise = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { markStarted = resolve; });
  return { promise, release, started, markStarted };
}

// One gate per adapter so each abort scenario starts from a real in-flight load.
const slowGates = { express: createGate(), fastify: createGate() };

async function loadProduct(adapter, id, signal) {
  loadCalls.set(id, (loadCalls.get(id) ?? 0) + 1);
  if (id === 'slow') {
    const gate = slowGates[adapter];
    signal.addEventListener('abort', () => { slowLoaderAborted = true; });
    gate.markStarted();
    await gate.promise;
  }
  return { id, name: 'Pro Plan', version: 1 };
}

const expressRoute = http.express((req, signal) =>
  loadProduct('express', (req.url ?? '/').split('/').pop(), signal),
);
const fastifyRoute = http.fastify((req, signal) =>
  loadProduct('fastify', (req.url ?? '/').split('/').pop(), signal),
);

function sendJson(res, statusCode, value) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(value));
}

const server = createServer((req, res) => {
  const url = req.url ?? '/';

  if (url.startsWith('/express/')) {
    expressRoute(req, res, (error) => {
      console.error('express route failed:', error);
      sendJson(res, 500, { error: 'Internal Server Error' });
    });
    return;
  }

  if (url.startsWith('/fastify/')) {
    const reply = {
      raw: res,
      header(name, value) { res.setHeader(name, value); },
    };
    fastifyRoute(req, reply).then(
      (value) => {
        if (value !== undefined && !res.writableEnded) {
          sendJson(res, 200, value);
        }
      },
      (error) => {
        console.error('fastify route failed:', error);
        if (!res.writableEnded) {
          sendJson(res, 500, { error: 'Internal Server Error' });
        }
      },
    );
    return;
  }

  sendJson(res, 404, { error: 'Not Found' });
});

async function waitFor(check, label) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

try {
  // 1. MISS -> FRESH through both framework adapters.
  for (const adapter of ['express', 'fastify']) {
    const productCallsBefore = loadCalls.get('42') ?? 0;

    const first = await fetch(`${baseUrl}/${adapter}/products/42`);
    const firstBody = await first.json();
    console.log(`${adapter}: first request  -> ${first.headers.get('x-route-cache')}`, firstBody);
    if (first.status !== 200 || first.headers.get('x-route-cache') !== 'MISS') {
      throw new Error(`${adapter}: expected 200 MISS`);
    }

    const second = await fetch(`${baseUrl}/${adapter}/products/42`);
    const secondBody = await second.json();
    console.log(`${adapter}: second request -> ${second.headers.get('x-route-cache')}`, secondBody);
    if (second.status !== 200 || second.headers.get('x-route-cache') !== 'FRESH') {
      throw new Error(`${adapter}: expected 200 FRESH`);
    }

    if (loadCalls.get('42') - productCallsBefore !== 1) {
      throw new Error(`${adapter}: expected one shared load for id 42`);
    }
  }

  // 2. Abort Caller 1 mid-flight while Caller 2 still completes with 200 OK.
  for (const adapter of ['express', 'fastify']) {
    const slowCallsBefore = loadCalls.get('slow') ?? 0;
    const missesBefore = shield.getStats().misses;
    const gate = slowGates[adapter];

    const caller1 = new AbortController();
    const abortedCall = fetch(`${baseUrl}/${adapter}/slow`, { signal: caller1.signal });
    const survivorCall = fetch(`${baseUrl}/${adapter}/slow`);

    await gate.started;
    await waitFor(() => shield.getStats().misses >= missesBefore + 2, 'both callers to join');
    caller1.abort();

    let caller1Error;
    try {
      await abortedCall;
    } catch (error) {
      caller1Error = error;
    }
    if (caller1Error?.name !== 'AbortError') {
      throw new Error(`${adapter}: expected Caller 1 to abort`);
    }

    gate.release();
    const survivor = await survivorCall;
    const body = await survivor.json();
    console.log(`${adapter}: Caller 1 aborted (${caller1Error.name}); Caller 2 -> ${survivor.status} ${survivor.headers.get('x-route-cache')}`, body);

    if (survivor.status !== 200) {
      throw new Error(`${adapter}: expected Caller 2 to get 200 OK`);
    }
    if (slowLoaderAborted) {
      throw new Error(`${adapter}: the shared load must not be aborted by Caller 1`);
    }
    if (loadCalls.get('slow') - slowCallsBefore !== 1) {
      throw new Error(`${adapter}: expected one shared load for the slow route`);
    }
  }

  console.log('08-express-fastify-and-abort: all checks passed');
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
