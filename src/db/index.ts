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

const EXPECTED_IDLE_DISCONNECT_CODES = new Set([
  '57P01', // admin_shutdown (Cloud SQL Developer Edition scale-to-zero / maintenance)
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '08006', // connection_failure
  'ECONNRESET',
  'EPIPE',
]);

function isExpectedIdleSqlDisconnect(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };
  if (typeof e.code === 'string' && EXPECTED_IDLE_DISCONNECT_CODES.has(e.code)) {
    return true;
  }
  const msg = typeof e.message === 'string' ? e.message.toLowerCase() : '';
  return (
    msg.includes('terminating connection due to administrator command') ||
    msg.includes('connection terminated unexpectedly') ||
    msg.includes('server closed the connection unexpectedly')
  );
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
      const code = (err as { code?: string })?.code ?? 'UNKNOWN';
      const msg = err instanceof Error ? err.message : String(err);
      if (isExpectedIdleSqlDisconnect(err)) {
        // Cloud SQL Developer Edition scales to zero when idle; pg.Pool automatically
        // evicts this idle socket and opens a fresh connection lazily on the next query.
        console.info(`[CloudSQL] Idle pool client closed by server (${code}); will reconnect lazily on next query.`);
        return;
      }
      console.warn(`[CloudSQL] Idle pool client error (${code}): ${msg}`);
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
