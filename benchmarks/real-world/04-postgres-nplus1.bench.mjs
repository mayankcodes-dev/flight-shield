// Benchmark #4: Real PostgreSQL N+1 Fan-out (BatchFlight vs individual SELECT)
// Counts real PostgreSQL queries executed against bench_users (500 rows) + pg_stat_user_tables idx_scan delta.
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { BatchFlight } from '../../dist/index.js';
import { percentile, seedDatabase, startPostgres } from './infra.mjs';

const { Pool } = pg;
const RESULTS_DIR = resolve(import.meta.dirname, 'results');
mkdirSync(RESULTS_DIR, { recursive: true });

// 500 fan-out lookups with realistic duplication (~50% hot repeated IDs, 250 unique IDs)
const LOOKUP_IDS = Array.from({ length: 500 }, (_, i) => ((i * 37) % 250) + 1);

async function getStats(pool) {
  await pool.query('SELECT pg_stat_clear_snapshot()');
  const res = await pool.query(
    `SELECT COALESCE(idx_scan, 0) + COALESCE(seq_scan, 0) AS total_scans FROM pg_stat_user_tables WHERE relname = 'bench_users'`,
  );
  const dbRes = await pool.query(
    `SELECT xact_commit FROM pg_stat_database WHERE datname = current_database()`,
  );
  return {
    scans: Number(res.rows[0]?.total_scans ?? 0),
    commits: Number(dbRes.rows[0]?.xact_commit ?? 0),
  };
}

const pgInstance = await startPostgres();
try {
  await seedDatabase(pgInstance.connectionString);
  const pool = new Pool({ connectionString: pgInstance.connectionString, max: 10 });
  const statPool = new Pool({ connectionString: pgInstance.connectionString, max: 1 });

  try {
    // Warm up TCP pool & Postgres cache
    await pool.query('SELECT id, name, email, role, plan FROM bench_users WHERE id = 1');

    // 1. Unbatched N+1 individual SELECTs
    let unbatchedQueries = 0;
    const unbatchedLatencies = [];
    const scanBefore1 = await getStats(statPool);
    const t0 = performance.now();
    const unbatchedRows = await Promise.all(
      LOOKUP_IDS.map(async (id) => {
        const s = performance.now();
        unbatchedQueries += 1;
        const r = await pool.query('SELECT id, name, email, role, plan FROM bench_users WHERE id = $1', [id]);
        unbatchedLatencies.push(performance.now() - s);
        return r.rows[0];
      }),
    );
    const unbatchedWallMs = performance.now() - t0;
    await pool.query('SELECT 1'); // let PG flush stats
    await new Promise((r) => setTimeout(r, 600));
    const scanAfter1 = await getStats(statPool);
    unbatchedLatencies.sort((a, b) => a - b);

    // 2. BatchFlight (dedup + ANY($1::int[]) + maxConcurrentBatches: 4)
    let batchedQueries = 0;
    let totalRowsFetched = 0;
    const loader = new BatchFlight(
      async (ids) => {
        batchedQueries += 1;
        const r = await pool.query(
          'SELECT id, name, email, role, plan FROM bench_users WHERE id = ANY($1::int[])',
          [ids],
        );
        totalRowsFetched += r.rows.length;
        return new Map(r.rows.map((row) => [row.id, row]));
      },
      { maxBatchSize: 50, maxWindowMs: 10, maxConcurrentBatches: 4 },
    );

    const batchedLatencies = [];
    const scanBefore2 = await getStats(statPool);
    const t1 = performance.now();
    const batchedRows = await Promise.all(
      LOOKUP_IDS.map(async (id) => {
        const s = performance.now();
        const row = await loader.load(id);
        batchedLatencies.push(performance.now() - s);
        return row;
      }),
    );
    const batchedWallMs = performance.now() - t1;
    await pool.query('SELECT 1');
    await new Promise((r) => setTimeout(r, 600));
    const scanAfter2 = await getStats(statPool);
    batchedLatencies.sort((a, b) => a - b);

    // 3. BatchFlight with SingleFlight-style in-flight coalescing (coalesceInFlight: true)
    let coalescedQueries = 0;
    let coalescedRowsFetched = 0;
    const coalescedLoader = new BatchFlight(
      async (ids) => {
        coalescedQueries += 1;
        const r = await pool.query(
          'SELECT id, name, email, role, plan FROM bench_users WHERE id = ANY($1::int[])',
          [ids],
        );
        coalescedRowsFetched += r.rows.length;
        return new Map(r.rows.map((row) => [row.id, row]));
      },
      { maxBatchSize: 50, maxWindowMs: 10, maxConcurrentBatches: 4, coalesceInFlight: true },
    );

    const coalescedLatencies = [];
    const scanBefore3 = await getStats(statPool);
    const t2 = performance.now();
    const coalescedRows = await Promise.all(
      LOOKUP_IDS.map(async (id) => {
        const s = performance.now();
        const row = await coalescedLoader.load(id);
        coalescedLatencies.push(performance.now() - s);
        return row;
      }),
    );
    const coalescedWallMs = performance.now() - t2;
    await pool.query('SELECT 1');
    await new Promise((r) => setTimeout(r, 600));
    const scanAfter3 = await getStats(statPool);
    coalescedLatencies.sort((a, b) => a - b);

    // Sanity check correctness: identical row count and matched IDs
    const matched =
      unbatchedRows.every((row, idx) => row.id === batchedRows[idx].id) &&
      unbatchedRows.every((row, idx) => row.id === coalescedRows[idx].id);
    if (!matched) {
      throw new Error('BatchFlight returned mismatched rows vs unbatched SELECTs!');
    }

    const report = {
      benchmark: 'postgres-nplus1',
      nodeVersion: process.version,
      database: pgInstance.label,
      lookups: LOOKUP_IDS.length,
      uniqueIds: new Set(LOOKUP_IDS).size,
      results: [
        {
          strategy: 'Unbatched SELECT (N+1)',
          sqlQueries: unbatchedQueries,
          pgTableScansDelta: Math.max(0, scanAfter1.scans - scanBefore1.scans),
          pgCommitsDelta: Math.max(0, scanAfter1.commits - scanBefore1.commits),
          p50Ms: Number(percentile(unbatchedLatencies, 50).toFixed(2)),
          p95Ms: Number(percentile(unbatchedLatencies, 95).toFixed(2)),
          p99Ms: Number(percentile(unbatchedLatencies, 99).toFixed(2)),
          wallMs: Number(unbatchedWallMs.toFixed(2)),
        },
        {
          strategy: 'BatchFlight (maxBatchSize: 50, maxConcurrent: 4)',
          sqlQueries: batchedQueries,
          rowsFetched: totalRowsFetched,
          pgTableScansDelta: Math.max(0, scanAfter2.scans - scanBefore2.scans),
          pgCommitsDelta: Math.max(0, scanAfter2.commits - scanBefore2.commits),
          p50Ms: Number(percentile(batchedLatencies, 50).toFixed(2)),
          p95Ms: Number(percentile(batchedLatencies, 95).toFixed(2)),
          p99Ms: Number(percentile(batchedLatencies, 99).toFixed(2)),
          wallMs: Number(unbatchedWallMs > 0 ? batchedWallMs.toFixed(2) : '0'),
        },
        {
          strategy: 'BatchFlight (coalesceInFlight: true, maxBatchSize: 50, maxConcurrent: 4)',
          sqlQueries: coalescedQueries,
          rowsFetched: coalescedRowsFetched,
          pgTableScansDelta: Math.max(0, scanAfter3.scans - scanBefore3.scans),
          pgCommitsDelta: Math.max(0, scanAfter3.commits - scanBefore3.commits),
          p50Ms: Number(percentile(coalescedLatencies, 50).toFixed(2)),
          p95Ms: Number(percentile(coalescedLatencies, 95).toFixed(2)),
          p99Ms: Number(percentile(coalescedLatencies, 99).toFixed(2)),
          wallMs: Number(coalescedWallMs.toFixed(2)),
        },
      ],
      queryReductionFactor: Number((unbatchedQueries / batchedQueries).toFixed(1)),
      coalescedQueryReductionFactor: Number((unbatchedQueries / coalescedQueries).toFixed(1)),
      speedupFactor: Number((unbatchedWallMs / batchedWallMs).toFixed(2)),
      coalescedSpeedupFactor: Number((unbatchedWallMs / coalescedWallMs).toFixed(2)),
    };

    writeFileSync(resolve(RESULTS_DIR, '04-postgres-nplus1.json'), JSON.stringify(report, null, 2));

    console.log(`Benchmark #4 — Real PostgreSQL N+1 (${pgInstance.label})`);
    console.log(`500 fan-out lookups (${report.uniqueIds} unique IDs), pg.Pool max=10\n`);
    console.log('| Strategy | SQL queries | Rows fetched | pg_stat scans | xact_commit Δ | p50 | p95 | p99 | Wall |');
    console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const r of report.results) {
      console.log(`| ${r.strategy} | ${r.sqlQueries} | ${r.rowsFetched ?? r.sqlQueries} | ${r.pgTableScansDelta} | ${r.pgCommitsDelta} | ${r.p50Ms} ms | ${r.p95Ms} ms | ${r.p99Ms} ms | ${r.wallMs} ms |`);
    }
    console.log(`\nReduction: ${report.queryReductionFactor}x (default) / ${report.coalescedQueryReductionFactor}x (coalesceInFlight) fewer SQL queries | ${report.speedupFactor}x / ${report.coalescedSpeedupFactor}x faster wall-clock | Correctness check: PASS (500/500 rows matched)`);
  } finally {
    await pool.end();
    await statPool.end();
  }
} finally {
  await pgInstance.stop();
}
