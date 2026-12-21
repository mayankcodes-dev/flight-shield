import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '../..');

describe('integration: universal runtime safety (zero Node builtins + numeric edge timers)', () => {
  it('passes static bundle scan confirming zero Node-only imports in dist/', async () => {
    const { stdout } = await execFileAsync(process.execPath, [resolve(ROOT, 'scripts/check-universal.mjs')], {
      cwd: ROOT,
    });
    expect(stdout).toContain('Universal JS check passed');
  });

  it('passes the pure Web-API runtime smoke suite under Node and simulated numeric-timer edge mode', async () => {
    const { stdout } = await execFileAsync(process.execPath, [resolve(ROOT, 'scripts/runtime-smoke.mjs')], {
      cwd: ROOT,
    });
    expect(stdout).toContain('Runtime smoke suite passed');
    expect(stdout).toContain('numeric-timer edge mode');
  });
});
