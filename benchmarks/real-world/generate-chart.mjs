// Generates a clean, dark-mode SVG chart directly from measured JSON in results/01-postgres-redis-chaos.json.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const RESULTS_DIR = resolve(import.meta.dirname, 'results');
const data = JSON.parse(readFileSync(resolve(RESULTS_DIR, '01-postgres-redis-chaos.json'), 'utf8'));

const WIDTH = 960;
const HEIGHT = 430;
const MARGIN = { top: 76, right: 36, bottom: 60, left: 68 };
const PLOT_W = WIDTH - MARGIN.left - MARGIN.right;
const PLOT_H = HEIGHT - MARGIN.top - MARGIN.bottom;

const delSeries = data.invalidationCliff.hardDelete.buckets;
const softSeries = data.invalidationCliff.softPurge.buckets;
const chaosNaive = data.redisChaos.naiveRedis.buckets;
const chaosShield = data.redisChaos.flightShield.buckets;

const maxT1 = Math.max(
  ...delSeries.map((b) => b.tMs),
  ...softSeries.map((b) => b.tMs),
  1000,
);
const maxY = Math.max(
  ...delSeries.map((b) => b.p99Ms),
  ...softSeries.map((b) => b.p99Ms),
  20,
) * 1.15;

// Split horizontally: left 62% = Invalidation Cliff (del vs softPurge), right 34% = Redis Chaos Error %
const gap = 46;
const leftW = Math.floor(PLOT_W * 0.62);
const rightX = MARGIN.left + leftW + gap;
const rightW = PLOT_W - leftW - gap;

function sx1(t) { return MARGIN.left + (t / maxT1) * leftW; }
function sy1(v) { return MARGIN.top + PLOT_H - (Math.min(v, maxY) / maxY) * PLOT_H; }

const maxT2 = Math.max(...chaosNaive.map((b) => b.tMs), ...chaosShield.map((b) => b.tMs), 1000);
function sx2(t) { return rightX + (t / maxT2) * rightW; }
function sy2(errPct) { return MARGIN.top + PLOT_H - (Math.min(errPct, 100) / 100) * PLOT_H; }

function pathFor(series, xFn, yFn, key) {
  return series
    .map((pt, i) => `${i === 0 ? 'M' : 'L'}${xFn(pt.tMs).toFixed(1)},${yFn(pt[key]).toFixed(1)}`)
    .join(' ');
}

const purgeLines = (data.invalidationCliff.purgeTimestampsMs ?? [])
  .map((t) => {
    const x = sx1(t).toFixed(1);
    return `<line x1="${x}" y1="${MARGIN.top}" x2="${x}" y2="${MARGIN.top + PLOT_H}" stroke="#334155" stroke-dasharray="4 4" stroke-width="1"/>`;
  })
  .join('\n  ');

const yTicks1 = [0, 0.25, 0.5, 0.75, 1]
  .map((frac) => {
    const val = maxY * frac;
    const y = sy1(val).toFixed(1);
    return `<line x1="${MARGIN.left}" y1="${y}" x2="${MARGIN.left + leftW}" y2="${y}" stroke="#1e293b" stroke-width="1"/>
  <text x="${MARGIN.left - 10}" y="${Number(y) + 4}" fill="#94a3b8" font-size="11" text-anchor="end">${val.toFixed(0)} ms</text>`;
  })
  .join('\n  ');

const yTicks2 = [0, 25, 50, 75, 100]
  .map((val) => {
    const y = sy2(val).toFixed(1);
    return `<line x1="${rightX}" y1="${y}" x2="${rightX + rightW}" y2="${y}" stroke="#1e293b" stroke-width="1"/>
  <text x="${rightX - 8}" y="${Number(y) + 4}" fill="#94a3b8" font-size="11" text-anchor="end">${val}%</text>`;
  })
  .join('\n  ');

const outageStart = data.redisChaos.outageWindowMs?.[0] ?? 2000;
const outageEnd = data.redisChaos.outageWindowMs?.[1] ?? 4000;
const bandX = sx2(outageStart).toFixed(1);
const bandW = (sx2(outageEnd) - sx2(outageStart)).toFixed(1);

const peakDelBucketP99 = Math.max(...delSeries.map((b) => b.p99Ms)).toFixed(1);
const peakSoftBucketP99 = Math.max(...softSeries.map((b) => b.p99Ms)).toFixed(1);

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" style="background:#0b1120;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif">
  <rect width="${WIDTH}" height="${HEIGHT}" rx="12" fill="#0b1120" stroke="#1e293b" stroke-width="1"/>

  <text x="${MARGIN.left}" y="30" fill="#f8fafc" font-size="18" font-weight="700">flight-shield — Real PostgreSQL + Redis 7 Spike &amp; Chaos Benchmark</text>
  <text x="${MARGIN.left}" y="50" fill="#94a3b8" font-size="12">${data.database} · ${data.redis} · Node ${data.nodeVersion}</text>

  <!-- Left panel: Invalidation cliff (p99 latency) -->
  <text x="${MARGIN.left}" y="${MARGIN.top - 10}" fill="#cbd5e1" font-size="12" font-weight="600">Cache Invalidation Cliff — p99 Latency (redis.del vs softPurge)</text>
  ${yTicks1}
  ${purgeLines}
  <path d="${pathFor(delSeries, sx1, sy1, 'p99Ms')}" fill="none" stroke="#f43f5e" stroke-width="2.5" stroke-linejoin="round"/>
  <path d="${pathFor(softSeries, sx1, sy1, 'p99Ms')}" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linejoin="round"/>
  <text x="${MARGIN.left + leftW / 2}" y="${HEIGHT - 22}" fill="#94a3b8" font-size="11" text-anchor="middle">Elapsed Time (dashed lines = invalidation events)</text>

  <!-- Left legend -->
  <rect x="${MARGIN.left + 8}" y="${MARGIN.top + 6}" width="290" height="44" rx="6" fill="#0f172a" fill-opacity="0.88" stroke="#1e293b"/>
  <rect x="${MARGIN.left + 16}" y="${MARGIN.top + 18}" width="12" height="3" fill="#f43f5e"/>
  <text x="${MARGIN.left + 34}" y="${MARGIN.top + 22}" fill="#fda4af" font-size="11">redis.del() (peak ${peakDelBucketP99} ms · p99 ${data.invalidationCliff.hardDelete.overallP99Ms} ms)</text>
  <rect x="${MARGIN.left + 16}" y="${MARGIN.top + 35}" width="12" height="3" fill="#10b981"/>
  <text x="${MARGIN.left + 34}" y="${MARGIN.top + 39}" fill="#6ee7b7" font-size="11">softPurge() (peak ${peakSoftBucketP99} ms · p99 ${data.invalidationCliff.softPurge.overallP99Ms} ms)</text>

  <!-- Right panel: Redis chaos outage error rate -->
  <text x="${rightX}" y="${MARGIN.top - 10}" fill="#cbd5e1" font-size="12" font-weight="600">Redis Killed Mid-Traffic — HTTP 5xx %</text>
  <rect x="${bandX}" y="${MARGIN.top}" width="${bandW}" height="${PLOT_H}" fill="#7f1d1d" fill-opacity="0.28"/>
  <text x="${Number(bandX) + Number(bandW) / 2}" y="${MARGIN.top + 16}" fill="#fca5a5" font-size="10" text-anchor="middle">REDIS DOWN</text>
  ${yTicks2}
  <path d="${pathFor(chaosNaive, sx2, sy2, 'errorPct')}" fill="none" stroke="#f43f5e" stroke-width="2.5" stroke-linejoin="round"/>
  <path d="${pathFor(chaosShield, sx2, sy2, 'errorPct')}" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linejoin="round"/>
  <text x="${rightX + rightW / 2}" y="${HEIGHT - 22}" fill="#94a3b8" font-size="11" text-anchor="middle">Elapsed Time (TCP dropped live)</text>

  <!-- Right legend -->
  <rect x="${rightX + 8}" y="${MARGIN.top + 22}" width="196" height="44" rx="6" fill="#0f172a" fill-opacity="0.90" stroke="#1e293b"/>
  <rect x="${rightX + 16}" y="${MARGIN.top + 34}" width="12" height="3" fill="#f43f5e"/>
  <text x="${rightX + 33}" y="${MARGIN.top + 38}" fill="#fda4af" font-size="11">Naive Redis (${data.redisChaos.naiveRedis.errorPct}% err)</text>
  <rect x="${rightX + 16}" y="${MARGIN.top + 51}" width="12" height="3" fill="#10b981"/>
  <text x="${rightX + 33}" y="${MARGIN.top + 55}" fill="#6ee7b7" font-size="11">flight-shield (${data.redisChaos.flightShield.errorPct}% err)</text>
</svg>
`;

const outPath = resolve(RESULTS_DIR, 'stampede-chaos-chart.svg');
writeFileSync(outPath, svg);
console.log(`Generated chart from measured JSON: ${outPath}`);
