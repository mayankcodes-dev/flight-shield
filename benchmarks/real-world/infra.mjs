// Shared real-infra helper for benchmarks/real-world.
// Connects to DATABASE_URL / REDIS_URL when running under Docker Compose, or
// automatically boots an isolated native PostgreSQL (embedded-postgres) + WSL Redis 7.
import { spawn, execSync } from 'node:child_process';
import { createConnection, createServer as createNetServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import EmbeddedPostgres from 'embedded-postgres';

const { Pool } = pg;

export function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

function canConnectTcp(host, port, timeoutMs = 600) {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function waitForTcp(host, port, retries = 40, intervalMs = 250) {
  for (let i = 0; i < retries; i += 1) {
    if (await canConnectTcp(host, port)) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for TCP ${host}:${port}`);
}

/**
 * Wraps a real Redis TCP endpoint with a local killable chaos proxy so outages
 * drop live sockets with ECONNRESET/ECONNREFUSED identically on Windows/Linux/Docker.
 */
export async function createChaosTcpProxy(targetHost, targetPort) {
  let down = false;
  const activeSockets = new Set();

  const server = createNetServer((clientSocket) => {
    clientSocket.on('error', () => {});
    if (down) {
      clientSocket.destroy();
      return;
    }
    const upstream = createConnection({ host: targetHost, port: targetPort });
    activeSockets.add(clientSocket);
    activeSockets.add(upstream);

    const dropBoth = () => {
      activeSockets.delete(clientSocket);
      activeSockets.delete(upstream);
      clientSocket.destroy();
      upstream.destroy();
    };

    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
    clientSocket.once('error', dropBoth);
    upstream.once('error', dropBoth);
    clientSocket.once('close', dropBoth);
    upstream.once('close', dropBoth);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    host: '127.0.0.1',
    port,
    get isDown() { return down; },
    drop() {
      down = true;
      for (const s of activeSockets) s.destroy();
      activeSockets.clear();
    },
    restore() {
      down = false;
    },
    async close() {
      down = true;
      for (const s of activeSockets) s.destroy();
      activeSockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export async function startRedis() {
  if (process.env.REDIS_URL) {
    const parsed = new URL(process.env.REDIS_URL);
    const host = parsed.hostname;
    const port = Number(parsed.port || 6379);
    await waitForTcp(host, port, 15, 200);
    return {
      host,
      port,
      label: `Redis (external ${host}:${port})`,
      async stop() {},
    };
  }

  // Try localhost:6379 first
  if (await canConnectTcp('127.0.0.1', 6379, 300)) {
    return {
      host: '127.0.0.1',
      port: 6379,
      label: 'Redis (local 127.0.0.1:6379)',
      async stop() {},
    };
  }

  // Boot an isolated Redis 7 process inside WSL Ubuntu bound to its interface
  const wslIp = execSync('wsl -d Ubuntu -- bash -lc "hostname -I"', { encoding: 'utf8' })
    .trim()
    .split(/\s+/)[0];
  const port = 16379;
  const child = spawn(
    'wsl',
    [
      '-d',
      'Ubuntu',
      '--',
      'redis-server',
      '--port',
      String(port),
      '--bind',
      '0.0.0.0',
      '--protected-mode',
      'no',
      '--save',
      '',
      '--appendonly',
      'no',
      '--maxmemory',
      '128mb',
    ],
    { stdio: 'ignore' },
  );

  // Check WSL IP first, then localhost forwarding
  let host = wslIp;
  try {
    await waitForTcp(wslIp, port, 25, 200);
  } catch {
    host = '127.0.0.1';
    await waitForTcp(host, port, 25, 200);
  }

  return {
    host,
    port,
    label: `Redis 7.0 (WSL ${host}:${port})`,
    async stop() {
      child.kill('SIGTERM');
      try {
        execSync(`wsl -d Ubuntu -- bash -lc "redis-cli -p ${port} SHUTDOWN NOSAVE 2>/dev/null || true"`, {
          stdio: 'ignore',
        });
      } catch {
        // Ignore shutdown errors if already stopped.
      }
    },
  };
}

export async function startPostgres() {
  if (process.env.DATABASE_URL) {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    await pool.query('SELECT 1');
    const ver = (await pool.query('SHOW server_version')).rows[0].server_version;
    await pool.end();
    return {
      connectionString: process.env.DATABASE_URL,
      label: `PostgreSQL ${ver} (external)`,
      async stop() {},
    };
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'fs-bench-pg-'));
  const port = 15432;
  const pgServer = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'bench',
    password: 'benchpassword',
    port,
    persistent: false,
    postgresFlags: ['-c', 'max_connections=30', '-c', 'shared_buffers=64MB'],
  });

  await pgServer.initialise();
  await pgServer.start();
  await pgServer.createDatabase('flight_shield_bench');

  const connectionString = `postgresql://bench:benchpassword@127.0.0.1:${port}/flight_shield_bench`;
  const check = new Pool({ connectionString, max: 2 });
  const ver = (await check.query('SHOW server_version')).rows[0].server_version;
  await check.end();

  return {
    connectionString,
    label: `PostgreSQL ${ver} (embedded-postgres, TCP 127.0.0.1:${port})`,
    async stop() {
      try {
        await pgServer.stop();
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  };
}

export async function seedDatabase(connectionString) {
  const pool = new Pool({ connectionString, max: 4 });
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS bench_products (
        id INTEGER PRIMARY KEY,
        sku TEXT NOT NULL,
        name TEXT NOT NULL,
        price_cents INTEGER NOT NULL,
        description TEXT NOT NULL,
        metadata JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS bench_users (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL,
        plan TEXT NOT NULL
      );
    `);

    const productCount = Number((await pool.query('SELECT COUNT(*) AS c FROM bench_products')).rows[0].c);
    if (productCount < 100) {
      await pool.query(`
        INSERT INTO bench_products (id, sku, name, price_cents, description, metadata)
        SELECT
          g,
          'SKU-' || LPAD(g::text, 5, '0'),
          'Product ' || g,
          1000 + (g * 73 % 9000),
          REPEAT('Production catalog specification block for benchmark payload. ', 8),
          jsonb_build_object('category', 'infra', 'region', 'us-east-1', 'tier', g % 4, 'active', true)
        FROM generate_series(1, 100) AS g
        ON CONFLICT (id) DO NOTHING;
      `);
    }

    const userCount = Number((await pool.query('SELECT COUNT(*) AS c FROM bench_users')).rows[0].c);
    if (userCount < 500) {
      await pool.query(`
        INSERT INTO bench_users (id, name, email, role, plan)
        SELECT
          g,
          'User ' || g,
          'user' || g || '@example.com',
          CASE WHEN g % 10 = 0 THEN 'admin' ELSE 'member' END,
          CASE WHEN g % 5 = 0 THEN 'enterprise' WHEN g % 2 = 0 THEN 'pro' ELSE 'free' END
        FROM generate_series(1, 500) AS g
        ON CONFLICT (id) DO NOTHING;
      `);
    }
  } finally {
    await pool.end();
  }
}
