import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('exactOptionalPropertyTypes compatibility', () => {
  it('public option and structural HTTP types compile under exactOptionalPropertyTypes', () => {
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const tsc = resolve(root, 'node_modules/typescript/bin/tsc');
    const result = spawnSync(
      process.execPath,
      [tsc, '--noEmit', '--exactOptionalPropertyTypes', '--verbatimModuleSyntax'],
      { cwd: root, encoding: 'utf8' },
    );

    const output = `${result.stdout}${result.stderr}`;
    // Vitest's failure reporter can crash on older Node (e.g. Map.groupBy missing on Node 20)
    // and then hide the assertion message, so write the tsc diagnostics directly as well.
    if (result.status !== 0) {
      process.stderr.write(`\n${output}\n`);
    }
    expect(result.status, output).toBe(0);
  }, 120_000);
});
