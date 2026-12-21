import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '../..');
const DIST_ESM = resolve(ROOT, 'dist/index.js');
const DIST_CJS = resolve(ROOT, 'dist/index.cjs');
const DIST_DTS = resolve(ROOT, 'dist/index.d.ts');
const DIST_DCTS = resolve(ROOT, 'dist/index.d.cts');
const DIST_HTTP_ESM = resolve(ROOT, 'dist/http.js');
const DIST_HTTP_CJS = resolve(ROOT, 'dist/http.cjs');
const DIST_HTTP_DTS = resolve(ROOT, 'dist/http.d.ts');
const DIST_HTTP_DCTS = resolve(ROOT, 'dist/http.d.cts');

function newestMtimeMs(dir: string): number {
  let max = 0;
  for (const name of readdirSync(dir)) {
    const full = resolve(dir, name);
    const st = statSync(full);
    if (st.mtimeMs > max) max = st.mtimeMs;
  }
  return max;
}

describe('integration: built ESM/CJS package, examples, and event-loop lifecycle', () => {
  beforeAll(async () => {
    const needsBuild =
      !existsSync(DIST_ESM) ||
      !existsSync(DIST_CJS) ||
      !existsSync(DIST_DTS) ||
      !existsSync(DIST_DCTS) ||
      !existsSync(DIST_HTTP_ESM) ||
      !existsSync(DIST_HTTP_CJS) ||
      !existsSync(DIST_HTTP_DTS) ||
      !existsSync(DIST_HTTP_DCTS) ||
      newestMtimeMs(resolve(ROOT, 'src')) > statSync(DIST_ESM).mtimeMs;

    if (needsBuild) {
      await execFileAsync(
        process.execPath,
        [resolve(ROOT, 'node_modules/tsup/dist/cli-default.js')],
        { cwd: ROOT },
      );
    }
  });

  it('exposes identical exports across built ESM and CJS bundles and shares global defaultSingleFlight', async () => {
    const esm = (await import(pathToFileURL(DIST_ESM).href)) as Record<string, unknown>;
    const require = createRequire(import.meta.url);
    const cjs = require(DIST_CJS) as Record<string, unknown>;

    const expectedKeys = [
      'BatchFlight',
      'MemoryCacheAdapter',
      'SingleFlight',
      'StampedeShield',
      'TieredCacheAdapter',
      'createRedisAdapter',
      'defaultSingleFlight',
      'flightShield',
      'serializeKey',
      'singleFlight',
    ];

    for (const key of expectedKeys) {
      expect(esm[key], `Missing ESM export: ${key}`).toBeDefined();
      expect(cjs[key], `Missing CJS export: ${key}`).toBeDefined();
    }

    expect(esm.flightShield).toBe('flight-shield');
    expect(cjs.flightShield).toBe('flight-shield');
    // Dual-package globalThis singleton check
    expect(esm.defaultSingleFlight).toBe(cjs.defaultSingleFlight);
    expect(esm.singleFlight).toBe(cjs.singleFlight);

    const httpEsm = (await import(pathToFileURL(DIST_HTTP_ESM).href)) as Record<string, unknown>;
    const httpCjs = require(DIST_HTTP_CJS) as Record<string, unknown>;
    for (const key of [
      'createHttpShield',
      'defaultHttpKey',
      'withExpressShield',
      'withFastifyShield',
      'withHonoShield',
      'withWebShield',
    ]) {
      expect(httpEsm[key], `Missing HTTP ESM export: ${key}`).toBeDefined();
      expect(httpCjs[key], `Missing HTTP CJS export: ${key}`).toBeDefined();
    }
  });

  it('executes every runnable example script cleanly against built package', async () => {
    const examplesDir = resolve(ROOT, 'examples');
    const exampleFiles = readdirSync(examplesDir)
      .filter((name) => name.endsWith('.mjs'))
      .sort();

    expect(exampleFiles.length).toBeGreaterThanOrEqual(4);

    for (const file of exampleFiles) {
      const { stdout, stderr } = await execFileAsync(process.execPath, [resolve(examplesDir, file)], {
        cwd: ROOT,
      });
      expect(stdout.length, `${file} produced empty stdout`).toBeGreaterThan(0);
      expect(stderr).not.toContain('UnhandledPromiseRejection');
    }
  });

  it('verifies BatchFlight keeps short CLI processes alive until flush while SingleFlight unref window exits cleanly', async () => {
    const batchScript = `
      import { BatchFlight } from ${JSON.stringify(pathToFileURL(DIST_ESM).href)};
      const batch = new BatchFlight(async (ids) => ids.map((id) => 'ok:' + id), { maxWindowMs: 40 });
      const value = await batch.load(7);
      console.log(value);
    `;
    const batchRun = await execFileAsync(process.execPath, ['--input-type=module', '-e', batchScript], {
      cwd: ROOT,
    });
    expect(batchRun.stdout.trim()).toBe('ok:7');

    // A pending 30_000ms maxFlightWindowMs timer must NOT block process exit once awaited or forgotten
    const unrefScript = `
      import { SingleFlight } from ${JSON.stringify(pathToFileURL(DIST_ESM).href)};
      const sf = new SingleFlight();
      const val = await sf.do('fast', async () => 'done', { maxFlightWindowMs: 30000 });
      console.log(val);
    `;
    const started = performance.now();
    const unrefRun = await execFileAsync(process.execPath, ['--input-type=module', '-e', unrefScript], {
      cwd: ROOT,
    });
    const elapsedMs = performance.now() - started;
    expect(unrefRun.stdout.trim()).toBe('done');
    expect(elapsedMs).toBeLessThan(3_000);
  });
});
