// check-universal.mjs — verifies zero Node-only imports in built ESM/CJS bundles
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const distDir = resolve(import.meta.dirname, '../dist');
const NODE_BUILTINS = [
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'crypto',
  'dgram',
  'dns',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'querystring',
  'readline',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'worker_threads',
  'zlib',
];

const builtinPattern = NODE_BUILTINS.join('|');
const importRegex = new RegExp(
  `(?:from\\s+['"](?:node:)?(?:${builtinPattern})(?:/[^'"]*)?['"]|require\\(\\s*['"](?:node:)?(?:${builtinPattern})(?:/[^'"]*)?['"]\\s*\\))`,
  'g',
);

const jsFiles = readdirSync(distDir).filter((f) => f.endsWith('.js') || f.endsWith('.cjs'));
if (jsFiles.length === 0) {
  throw new Error('dist/ contains no built JS/CJS bundles. Run npm run build first.');
}

const violations = [];
for (const file of jsFiles) {
  const content = readFileSync(resolve(distDir, file), 'utf8');
  const matches = content.match(importRegex);
  if (matches !== null) {
    violations.push(`${file}: ${matches.join(', ')}`);
  }
}

if (violations.length > 0) {
  console.error('Universal JS check FAILED — Node-only imports found:');
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(`Universal JS check passed (${jsFiles.length} bundles verified free of Node-only imports): ${jsFiles.join(', ')}`);
