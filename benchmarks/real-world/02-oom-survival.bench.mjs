// Benchmark #2: Memory OOM Survival (--max-old-space-size=128)
// Spawns two isolated child Node.js processes ingesting 1,000 x 250 KB JSON payloads (250 MB cumulative).
// Unbounded Map crashes with V8 OOM; MemoryCacheAdapter({ maxBytes: 16 MiB }) survives cleanly.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = resolve(import.meta.dirname, '../..');
const DIST_URL = pathToFileURL(resolve(ROOT, 'dist/index.js')).href;
const RESULTS_DIR = resolve(import.meta.dirname, 'results');
mkdirSync(RESULTS_DIR, { recursive: true });

const HEAP_LIMIT_MB = 128;
const ITEM_COUNT = 1_000;
const PAYLOAD_BYTES = 250 * 1024;
const BUDGET_BYTES = 16 * 1024 * 1024;

function runWorker(label, code) {
  const startedAt = performance.now();
  const res = spawnSync(
    process.execPath,
    [`--max-old-space-size=${HEAP_LIMIT_MB}`, '--input-type=module', '-e', code],
    {
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  const elapsedMs = performance.now() - startedAt;
  const stderr = (res.stderr ?? '').trim();
  const stdout = (res.stdout ?? '').trim();
  const oomMatch = stderr.match(/FATAL ERROR:.*$/m);

  let metrics = null;
  const jsonLine = stdout.split('\n').reverse().find((line) => line.startsWith('{'));
  if (jsonLine) {
    try {
      metrics = JSON.parse(jsonLine);
    } catch {
      metrics = null;
    }
  }

  return {
    label,
    exitCode: res.status,
    signal: res.signal,
    crashedWithOom: /heap out of memory|allocation failed/i.test(stderr),
    errorHeadline: oomMatch ? oomMatch[0] : (res.status === 0 ? null : stderr.split('\n')[0] || null),
    elapsedMs: Number(elapsedMs.toFixed(1)),
    metrics,
  };
}

// Unique non-deduplicable 250 KB JSON payload generator (forces real V8 heap allocation,
// defeating V8 cons-string / rope sharing that affects `'x'.repeat(...)`).
const UNIQUE_GEN = `
  const base = new Uint8Array(${PAYLOAD_BYTES});
  const dec = new TextDecoder();
  function makePayload(i) {
    const seed = (i + 1) * 2654435761;
    // Mutate across the buffer and copy into a unique UTF-8 string (mirrors real API JSON).
    for (let o = 0; o < base.length; o += 1) {
      base[o] = 65 + (((seed + o * 31) >>> 0) % 26);
    }
    return { id: i, body: dec.decode(base) };
  }
`;

const naiveCode = `
  ${UNIQUE_GEN}
  const cache = new Map();
  let peakHeap = 0;
  let peakRss = 0;
  for (let i = 0; i < ${ITEM_COUNT}; i += 1) {
    cache.set('resp:' + i, makePayload(i));
    if (i % 10 === 0) {
      const m = process.memoryUsage();
      if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
      if (m.rss > peakRss) peakRss = m.rss;
    }
  }
  console.log(JSON.stringify({ items: cache.size, peakHeapMB: +(peakHeap / 1048576).toFixed(2), peakRssMB: +(peakRss / 1048576).toFixed(2) }));
`;

const shieldedCode = `
  import { MemoryCacheAdapter } from ${JSON.stringify(DIST_URL)};
  ${UNIQUE_GEN}
  const cache = new MemoryCacheAdapter({ maxEntries: 10_000, maxBytes: ${BUDGET_BYTES} });
  let peakHeap = 0;
  let peakRss = 0;
  for (let i = 0; i < ${ITEM_COUNT}; i += 1) {
    const now = Date.now();
    cache.set(
      'resp:' + i,
      { value: makePayload(i), deltaMs: 1, expiry: now + 60_000, staleExpiry: now + 120_000 },
      120_000,
    );
    if (i % 10 === 0) {
      const m = process.memoryUsage();
      if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
      if (m.rss > peakRss) peakRss = m.rss;
    }
  }
  const m = process.memoryUsage();
  if (m.heapUsed > peakHeap) peakHeap = m.heapUsed;
  if (m.rss > peakRss) peakRss = m.rss;
  console.log(JSON.stringify({
    itemsProcessed: ${ITEM_COUNT},
    retainedEntries: cache.size,
    retainedBytesMB: +(cache.byteSize / 1048576).toFixed(2),
    budgetMB: ${BUDGET_BYTES / 1048576},
    peakHeapMB: +(peakHeap / 1048576).toFixed(2),
    peakRssMB: +(peakRss / 1048576).toFixed(2),
  }));
`;

console.log(`Running Benchmark #2 — Memory OOM Survival (Node ${process.version}, --max-old-space-size=${HEAP_LIMIT_MB}, ${ITEM_COUNT} x ${PAYLOAD_BYTES / 1024} KB = ${(ITEM_COUNT * PAYLOAD_BYTES) / 1048576} MB)\n`);

const naive = runWorker('Unbounded Map', naiveCode);
const shielded = runWorker('MemoryCacheAdapter (maxBytes: 16 MiB)', shieldedCode);

const report = {
  benchmark: 'oom-survival',
  nodeVersion: process.version,
  platform: `${process.platform}-${process.arch}`,
  heapLimitMB: HEAP_LIMIT_MB,
  itemCount: ITEM_COUNT,
  payloadBytes: PAYLOAD_BYTES,
  totalIngestedMB: (ITEM_COUNT * PAYLOAD_BYTES) / 1048576,
  budgetMB: BUDGET_BYTES / 1048576,
  results: [naive, shielded],
};

writeFileSync(resolve(RESULTS_DIR, '02-oom-survival.json'), JSON.stringify(report, null, 2));

console.log('| Cache | Exit code | Outcome | Retained | Peak Heap | Peak RSS | Time |');
console.log('| --- | ---: | --- | --- | ---: | ---: | ---: |');
for (const r of report.results) {
  const outcome = r.crashedWithOom ? 'CRASH (OOM)' : r.exitCode === 0 ? 'SURVIVED' : `EXIT ${r.exitCode}`;
  const retained = r.metrics?.retainedBytesMB !== undefined
    ? `${r.metrics.retainedEntries} entries (${r.metrics.retainedBytesMB} MiB)`
    : r.crashedWithOom ? 'crashed' : `${r.metrics?.items ?? 0}`;
  const peakHeap = r.metrics?.peakHeapMB !== undefined ? `${r.metrics.peakHeapMB} MiB` : 'exceeded 128 MiB';
  const peakRss = r.metrics?.peakRssMB !== undefined ? `${r.metrics.peakRssMB} MiB` : 'OOM';
  console.log(`| ${r.label} | ${r.exitCode ?? r.signal} | ${outcome} | ${retained} | ${peakHeap} | ${peakRss} | ${r.elapsedMs} ms |`);
}
if (naive.errorHeadline) {
  console.log(`\nNaive Map stderr headline: ${naive.errorHeadline}`);
}
