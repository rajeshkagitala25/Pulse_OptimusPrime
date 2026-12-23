import fs from 'node:fs';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export function isSqlConfigured(): boolean {
  return Boolean(
    process.env['SQL_HOST'] &&
      process.env['SQL_USER'] &&
      process.env['SQL_PASSWORD'] &&
      process.env['SQL_DB_NAME']
  );
}

/**
 * Zero-network check verifying that the Cloud SQL Auth Proxy Unix socket file exists
 * (when SQL_HOST is a Unix socket directory like `/app/cloudsql/...`). Prevents ENOENT
 * error floods during the brief 1-2s window when the sidecar proxy refreshes its socket.
 */
export function isSqlSocketAvailable(): boolean {
  if (!isSqlConfigured()) return false;
  const host = process.env['SQL_HOST'] ?? '';
  if (host.startsWith('/')) {
    try {
      return fs.existsSync(path.join(host, '.s.PGSQL.5432'));
    } catch {
      return false;
    }
  }
  return true;
}

const TRANSIENT_PROXY_ERROR_CODES = new Set([
  '57P01', // admin_shutdown (Cloud SQL Developer Edition scale-to-zero / maintenance)
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ENOENT',
  'ETIMEDOUT',
]);

function extractErrorChain(err: unknown): Array<{ code?: string; message?: string }> {
  const chain: Array<{ code?: string; message?: string }> = [];
  let cur: unknown = err;
  let depth = 0;
  while (cur && typeof cur === 'object' && depth < 5) {
    const obj = cur as { code?: unknown; message?: unknown; cause?: unknown };
    chain.push({
      code: typeof obj.code === 'string' ? obj.code : undefined,
      message: typeof obj.message === 'string' ? obj.message : undefined,
    });
    cur = obj.cause;
    depth += 1;
  }
  return chain;
}

export function isTransientSqlProxyError(err: unknown): boolean {
  const chain = extractErrorChain(err);
  for (const item of chain) {
    if (item.code && TRANSIENT_PROXY_ERROR_CODES.has(item.code)) {
      return true;
    }
    const msg = (item.message ?? '').toLowerCase();
    if (
      msg.includes('terminating connection due to administrator command') ||
      msg.includes('connection terminated unexpectedly') ||
      msg.includes('server closed the connection unexpectedly') ||
      msg.includes('write epipe') ||
      msg.includes('connect enoent') ||
      msg.includes('.s.pgsql.5432') ||
      msg.includes('econnreset') ||
      msg.includes('econnrefused')
    ) {
      return true;
    }
  }
  return false;
}

export function formatSqlErrorSummary(err: unknown): string {
  const chain = extractErrorChain(err);
  const root = chain[chain.length - 1];
  const top = chain[0];
  const code = root?.code || top?.code;
  const msg = root?.message || top?.message || String(err);
  return code ? `${code}: ${msg}` : msg;
}

const TRANSIENT_BACKOFF_MS = 12_000;
let transientBackoffUntilMs = 0;
let lastBackoffWarnMs = 0;

export function isSqlInTransientBackoff(): boolean {
  return Date.now() < transientBackoffUntilMs;
}

export function markTransientSqlBackoff(context: string, err: unknown): void {
  const now = Date.now();
  transientBackoffUntilMs = now + TRANSIENT_BACKOFF_MS;
  // Emit at most one concise warning per cooldown window instead of flooding stderr
  if (now - lastBackoffWarnMs >= TRANSIENT_BACKOFF_MS) {
    lastBackoffWarnMs = now;
    console.warn(
      `[CloudSQL] Transient proxy/socket interruption during ${context} (${formatSqlErrorSummary(err)}); pausing background DB writes for ${Math.round(TRANSIENT_BACKOFF_MS / 1000)}s.`
    );
  }
}

export function clearTransientSqlBackoff(): void {
  transientBackoffUntilMs = 0;
}

export const createPool = (): Pool => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 10,
      idleTimeoutMillis: 20_000,
      connectionTimeoutMillis: 15_000,
      allowExitOnIdle: true,
    });

    global._postgresPool.on('error', (err) => {
      if (isTransientSqlProxyError(err)) {
        // Cloud SQL Developer Edition scales to zero or sidecar proxy refreshes socket;
        // pg.Pool evicts the dead idle socket and reconnects lazily on the next query.
        markTransientSqlBackoff('idle-pool', err);
        return;
      }
      console.warn(`[CloudSQL] Idle pool client error (${formatSqlErrorSummary(err)})`);
    });
  }
  return global._postgresPool;
};

export const pool = createPool();
export const db = drizzle(pool, { schema });

export function getPoolMetrics(): {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  maxConnections: number;
} {
  return {
    totalCount: pool.totalCount,
    idleCount: pool.idleCount,
    waitingCount: pool.waitingCount,
    maxConnections: 10,
  };
}
