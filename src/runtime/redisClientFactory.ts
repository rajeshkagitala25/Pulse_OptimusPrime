import net from 'node:net';
import tls from 'node:tls';
import type { RedisLikeClient } from './stateRepository.ts';

export type Resp2Value = string | number | null | Resp2Value[];

interface ParsedResp2Success {
  readonly status: 'OK';
  readonly value: Resp2Value;
  readonly isError: boolean;
  readonly errorMessage?: string;
  readonly nextOffset: number;
}

interface ParsedResp2Incomplete {
  readonly status: 'INCOMPLETE';
}

type ParseResp2Result = ParsedResp2Success | ParsedResp2Incomplete;

interface ParsedRedisUrl {
  readonly tls: boolean;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly db: number;
}

export interface Resp2RedisClientOptions {
  readonly url: string;
  readonly commandTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly rejectUnauthorized?: boolean;
}

export interface UpstashRestRedisClientOptions {
  readonly restUrl: string;
  readonly restToken?: string;
  readonly fetchImpl?: typeof fetch;
  readonly commandTimeoutMs?: number;
}

export interface CreateRedisClientFromEnvOptions {
  readonly env?: Record<string, string | undefined>;
  readonly redisUrl?: string;
  readonly upstashRestUrl?: string;
  readonly upstashRestToken?: string;
  readonly fetchImpl?: typeof fetch;
  readonly commandTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly rejectUnauthorized?: boolean;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 5_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const CRLF = Buffer.from('\r\n', 'ascii');

function isIpLiteral(host: string): boolean {
  return net.isIP(host) !== 0;
}

function sanitizeRedisError(err: unknown, secrets: readonly string[]): string {
  const parts: string[] = [];
  if (err instanceof Error) {
    parts.push(err.message);
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && cause.message !== err.message) {
      parts.push(cause.message);
    } else if (typeof cause === 'string' && cause) {
      parts.push(cause);
    }
  } else {
    parts.push(String(err));
  }
  let msg = parts.join(' | ');
  for (const secret of secrets) {
    if (!secret) continue;
    msg = msg.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      msg = msg.split(encoded).join('[REDACTED]');
    }
  }
  msg = msg.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  msg = msg.replace(/(rediss?:\/\/[^:/@\s]*:)[^@\s]+@/gi, '$1[REDACTED]@');
  return msg.slice(0, 400);
}

/**
 * Parses a `redis://` or `rediss://` URL safely (stripping IPv6 brackets, percent-decoding credentials,
 * validating DB index 0..15) without ever echoing plaintext credentials in error messages.
 */
export function parseRedisUrl(rawUrl: string): ParsedRedisUrl {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid REDIS_URL format');
  }

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error(`Unsupported Redis URL protocol "${parsed.protocol}" (expected redis: or rediss:)`);
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host) {
    throw new Error('Invalid REDIS_URL: missing hostname');
  }

  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid REDIS_URL: port must be an integer between 1 and 65535');
  }

  let username = '';
  let password = '';
  try {
    username = parsed.username ? decodeURIComponent(parsed.username) : '';
    password = parsed.password ? decodeURIComponent(parsed.password) : '';
  } catch {
    throw new Error('Invalid percent-encoding in Redis URL credentials');
  }

  const dbSegment = parsed.pathname.replace(/^\/+/, '');
  let db = 0;
  if (dbSegment.length > 0) {
    if (!/^\d+$/.test(dbSegment)) {
      throw new Error(`Invalid REDIS_URL database index "${dbSegment}"`);
    }
    db = Number.parseInt(dbSegment, 10);
    if (db < 0 || db > 15) {
      throw new Error(`Invalid REDIS_URL database index ${db} (expected 0..15)`);
    }
  }

  return {
    tls: parsed.protocol === 'rediss:',
    host,
    port,
    username,
    password,
    db,
  };
}

/**
 * Encodes a Redis command array into a RESP2 wire Buffer using exact UTF-8 byte lengths.
 */
export function encodeResp2Command(args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'ascii')];
  for (const arg of args) {
    const payload = Buffer.from(arg, 'utf8');
    parts.push(Buffer.from(`$${payload.byteLength}\r\n`, 'ascii'));
    parts.push(payload);
    parts.push(CRLF);
  }
  return Buffer.concat(parts);
}

/**
 * Parses a single RESP2 frame from a raw Buffer starting at `offset`.
 * Handles TCP fragmentation, coalesced frames, embedded `\r\n` inside bulk strings,
 * multibyte UTF-8, `$-1`/`*-1` nulls, and nested arrays.
 */
export function parseResp2Frame(buf: Buffer, offset = 0): ParseResp2Result {
  if (offset >= buf.length) {
    return { status: 'INCOMPLETE' };
  }

  const prefix = buf[offset];
  const crlf = buf.indexOf(CRLF, offset + 1);
  if (crlf === -1) {
    return { status: 'INCOMPLETE' };
  }

  // '+' Simple String
  if (prefix === 0x2b) {
    return {
      status: 'OK',
      value: buf.toString('utf8', offset + 1, crlf),
      isError: false,
      nextOffset: crlf + 2,
    };
  }

  // '-' Error
  if (prefix === 0x2d) {
    return {
      status: 'OK',
      value: null,
      isError: true,
      errorMessage: buf.toString('utf8', offset + 1, crlf),
      nextOffset: crlf + 2,
    };
  }

  // ':' Integer
  if (prefix === 0x3a) {
    const rawInt = buf.toString('ascii', offset + 1, crlf);
    return {
      status: 'OK',
      value: Number.parseInt(rawInt, 10),
      isError: false,
      nextOffset: crlf + 2,
    };
  }

  // '$' Bulk String
  if (prefix === 0x24) {
    const len = Number.parseInt(buf.toString('ascii', offset + 1, crlf), 10);
    if (len === -1) {
      return {
        status: 'OK',
        value: null,
        isError: false,
        nextOffset: crlf + 2,
      };
    }
    if (!Number.isInteger(len) || len < 0) {
      return {
        status: 'OK',
        value: null,
        isError: true,
        errorMessage: `Malformed RESP2 bulk string length: ${len}`,
        nextOffset: crlf + 2,
      };
    }
    const bodyStart = crlf + 2;
    const bodyEnd = bodyStart + len;
    if (bodyEnd + 2 > buf.length) {
      return { status: 'INCOMPLETE' };
    }
    return {
      status: 'OK',
      value: buf.toString('utf8', bodyStart, bodyEnd),
      isError: false,
      nextOffset: bodyEnd + 2,
    };
  }

  // '*' Array
  if (prefix === 0x2a) {
    const count = Number.parseInt(buf.toString('ascii', offset + 1, crlf), 10);
    if (count === -1) {
      return {
        status: 'OK',
        value: null,
        isError: false,
        nextOffset: crlf + 2,
      };
    }
    if (!Number.isInteger(count) || count < 0) {
      return {
        status: 'OK',
        value: null,
        isError: true,
        errorMessage: `Malformed RESP2 array length: ${count}`,
        nextOffset: crlf + 2,
      };
    }
    const items: Resp2Value[] = [];
    let cursor = crlf + 2;
    let hasError = false;
    let firstError: string | undefined;
    for (let i = 0; i < count; i++) {
      const elem = parseResp2Frame(buf, cursor);
      if (elem.status === 'INCOMPLETE') {
        return { status: 'INCOMPLETE' };
      }
      if (elem.isError && !hasError) {
        hasError = true;
        firstError = elem.errorMessage;
      } else if (!hasError) {
        items.push(elem.value);
      }
      cursor = elem.nextOffset;
    }
    if (hasError) {
      return {
        status: 'OK',
        value: null,
        isError: true,
        errorMessage: firstError,
        nextOffset: cursor,
      };
    }
    return {
      status: 'OK',
      value: items,
      isError: false,
      nextOffset: cursor,
    };
  }

  return {
    status: 'OK',
    value: null,
    isError: true,
    errorMessage: `Unexpected RESP2 type byte 0x${prefix.toString(16)}`,
    nextOffset: crlf + 2,
  };
}

interface PendingCommand {
  resolve: (value: Resp2Value) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Zero-dependency native Node 22 `net`/`tls` RESP2 Redis client supporting `redis://` & `rediss://`,
 * ACL/legacy `AUTH`, `SELECT`, pipelining, timeouts, `.unref()` idle sockets, and clean `close()`.
 */
export class Resp2RedisClient implements RedisLikeClient {
  private readonly config: ParsedRedisUrl;
  private readonly commandTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly rejectUnauthorized: boolean;
  private readonly secrets: string[];

  private socket: net.Socket | tls.TLSSocket | null = null;
  private connectingSocket: net.Socket | tls.TLSSocket | null = null;
  private connectTimer: NodeJS.Timeout | null = null;
  private rejectConnecting: ((err: Error) => void) | null = null;
  private connectPromise: Promise<void> | null = null;
  private rxBuf: Buffer = Buffer.alloc(0);
  private pending: PendingCommand[] = [];
  private closed = false;

  constructor(options: Resp2RedisClientOptions | string) {
    const opts: Resp2RedisClientOptions =
      typeof options === 'string' ? { url: options } : options;
    this.config = parseRedisUrl(opts.url);
    this.commandTimeoutMs = opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.rejectUnauthorized = opts.rejectUnauthorized ?? true;
    this.secrets = [this.config.password].filter(Boolean);
  }

  private rejectAllPending(err: Error): void {
    const waiters = this.pending;
    this.pending = [];
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  private resetSocket(err?: Error): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    const connecting = this.connectingSocket;
    this.connectingSocket = null;
    const rejectConn = this.rejectConnecting;
    this.rejectConnecting = null;
    if (connecting) {
      connecting.removeAllListeners();
      connecting.destroy();
    }
    if (rejectConn) {
      rejectConn(err ?? new Error('Redis socket reset'));
    }

    const sock = this.socket;
    this.socket = null;
    this.rxBuf = Buffer.alloc(0);
    if (sock) {
      sock.removeAllListeners();
      sock.destroy();
    }
    if (err) {
      this.rejectAllPending(err);
    }
  }

  private handleData(chunk: Buffer): void {
    this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);
    let offset = 0;

    while (offset < this.rxBuf.length) {
      const parsed = parseResp2Frame(this.rxBuf, offset);
      if (parsed.status === 'INCOMPLETE') {
        break;
      }
      offset = parsed.nextOffset;
      const waiter = this.pending.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        if (parsed.isError) {
          waiter.reject(
            new Error(
              `Redis error: ${sanitizeRedisError(parsed.errorMessage ?? 'ERR', this.secrets)}`
            )
          );
        } else {
          waiter.resolve(parsed.value);
        }
      }
    }

    if (offset > 0) {
      this.rxBuf = offset >= this.rxBuf.length ? Buffer.alloc(0) : Buffer.from(this.rxBuf.subarray(offset));
    }

    if (this.pending.length === 0 && this.socket && !this.socket.destroyed) {
      this.socket.unref();
    }
  }

  private sendRawOnSocket(
    sock: net.Socket | tls.TLSSocket,
    args: readonly string[]
  ): Promise<Resp2Value> {
    return new Promise<Resp2Value>((resolve, reject) => {
      if (this.closed) {
        reject(new Error('Redis client closed'));
        return;
      }
      const timer = setTimeout(() => {
        const idx = this.pending.indexOf(entry);
        if (idx !== -1) {
          this.pending.splice(idx, 1);
        }
        const timeoutErr = new Error(
          `Redis command ${args[0] ?? ''} timed out after ${this.commandTimeoutMs}ms`
        );
        reject(timeoutErr);
        // Reset socket to prevent RESP2 FIFO stream desync from late replies
        this.resetSocket(new Error('Redis connection reset after command timeout'));
      }, this.commandTimeoutMs);
      timer.unref();

      const entry: PendingCommand = { resolve, reject, timer };
      this.pending.push(entry);
      sock.ref();

      try {
        sock.write(encodeResp2Command(args));
      } catch (err) {
        const idx = this.pending.indexOf(entry);
        if (idx !== -1) {
          this.pending.splice(idx, 1);
        }
        clearTimeout(timer);
        reject(new Error(sanitizeRedisError(err, this.secrets)));
      }
    });
  }

  private async ensureConnected(): Promise<net.Socket | tls.TLSSocket> {
    if (this.closed) {
      throw new Error('Redis client closed');
    }
    if (this.socket && !this.socket.destroyed && !this.connectPromise) {
      return this.socket;
    }
    if (!this.connectPromise) {
      this.connectPromise = this.connectAndHandshake().finally(() => {
        this.connectPromise = null;
      });
    }
    await this.connectPromise;
    if (this.closed) {
      throw new Error('Redis client closed');
    }
    if (!this.socket || this.socket.destroyed) {
      throw new Error('Redis socket unavailable after connect');
    }
    return this.socket;
  }

  private async connectAndHandshake(): Promise<void> {
    const sock: net.Socket | tls.TLSSocket = this.config.tls
      ? tls.connect({
          host: this.config.host,
          port: this.config.port,
          servername: isIpLiteral(this.config.host) ? undefined : this.config.host,
          rejectUnauthorized: this.rejectUnauthorized,
        })
      : net.createConnection({
          host: this.config.host,
          port: this.config.port,
        });

    sock.setNoDelay(true);
    this.connectingSocket = sock;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const readyEvent = this.config.tls ? 'secureConnect' : 'connect';

      const cleanupConnectState = () => {
        if (this.connectTimer === timer) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
        } else {
          clearTimeout(timer);
        }
        if (this.connectingSocket === sock) {
          this.connectingSocket = null;
        }
        if (this.rejectConnecting === onAbort) {
          this.rejectConnecting = null;
        }
        sock.off(readyEvent, onReady);
        sock.off('error', onError);
      };

      const onAbort = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupConnectState();
        sock.destroy();
        reject(err);
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupConnectState();
        sock.destroy();
        reject(
          new Error(
            `Redis connect to ${this.config.host}:${this.config.port} timed out after ${this.connectTimeoutMs}ms`
          )
        );
      }, this.connectTimeoutMs);
      timer.unref();
      this.connectTimer = timer;
      this.rejectConnecting = onAbort;

      const onReady = () => {
        if (settled) return;
        settled = true;
        cleanupConnectState();
        resolve();
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupConnectState();
        sock.destroy();
        reject(new Error(`Redis connect failed: ${sanitizeRedisError(err, this.secrets)}`));
      };

      sock.once(readyEvent, onReady);
      sock.once('error', onError);
    });

    if (this.closed) {
      sock.destroy();
      throw new Error('Redis client closed');
    }

    this.socket = sock;
    this.rxBuf = Buffer.alloc(0);

    sock.on('data', (chunk: Buffer) => this.handleData(chunk));
    sock.on('error', (err: Error) => {
      if (this.socket === sock) {
        this.resetSocket(new Error(`Redis socket error: ${sanitizeRedisError(err, this.secrets)}`));
      }
    });
    sock.on('close', () => {
      if (this.socket === sock) {
        this.socket = null;
        this.rxBuf = Buffer.alloc(0);
        this.rejectAllPending(new Error('Redis socket closed'));
      }
    });

    try {
      if (this.config.username && this.config.password) {
        await this.sendRawOnSocket(sock, ['AUTH', this.config.username, this.config.password]);
      } else if (this.config.password) {
        await this.sendRawOnSocket(sock, ['AUTH', this.config.password]);
      }
      if (this.config.db > 0) {
        await this.sendRawOnSocket(sock, ['SELECT', String(this.config.db)]);
      }
    } catch (err) {
      const sanitized = new Error(`Redis handshake failed: ${sanitizeRedisError(err, this.secrets)}`);
      this.resetSocket(sanitized);
      throw sanitized;
    }

    if (this.pending.length === 0 && this.socket && !this.socket.destroyed) {
      this.socket.unref();
    }
  }

  async sendCommand(args: readonly string[]): Promise<Resp2Value> {
    const sock = await this.ensureConnected();
    return this.sendRawOnSocket(sock, args);
  }

  async ping(): Promise<string> {
    const res = await this.sendCommand(['PING']);
    return res == null ? 'PONG' : String(res);
  }

  async get(key: string): Promise<string | null> {
    const res = await this.sendCommand(['GET', key]);
    return res == null ? null : String(res);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<unknown> {
    if (ttlSeconds !== undefined && Number.isFinite(ttlSeconds) && ttlSeconds > 0) {
      return this.sendCommand([
        'SET',
        key,
        value,
        'EX',
        String(Math.max(1, Math.floor(ttlSeconds))),
      ]);
    }
    return this.sendCommand(['SET', key, value]);
  }

  async del(key: string): Promise<number> {
    const res = await this.sendCommand(['DEL', key]);
    return typeof res === 'number' ? res : Number(res ?? 0);
  }

  async mget(keys: readonly string[]): Promise<Array<string | null>> {
    if (keys.length === 0) return [];
    const res = await this.sendCommand(['MGET', ...keys]);
    if (!Array.isArray(res)) return [];
    return res.map((v) => (v == null ? null : String(v)));
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    if (members.length === 0) return 0;
    const res = await this.sendCommand(['SADD', key, ...members]);
    return typeof res === 'number' ? res : Number(res ?? 0);
  }

  async smembers(key: string): Promise<string[]> {
    const res = await this.sendCommand(['SMEMBERS', key]);
    if (!Array.isArray(res)) return [];
    return res.filter((v): v is string | number => v != null).map(String);
  }

  async keys(pattern: string): Promise<string[]> {
    const res = await this.sendCommand(['KEYS', pattern]);
    if (!Array.isArray(res)) return [];
    return res.filter((v): v is string | number => v != null).map(String);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.resetSocket(new Error('Redis client closed'));
  }
}

/**
 * Zero-dependency Upstash Redis REST API client (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`).
 */
export class UpstashRestRedisClient implements RedisLikeClient {
  private readonly restUrl: string;
  private readonly restToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly commandTimeoutMs: number;

  constructor(options: UpstashRestRedisClientOptions) {
    const trimmedUrl = options.restUrl.trim().replace(/\/+$/, '');
    if (!trimmedUrl) {
      throw new Error('UpstashRestRedisClient requires a non-empty restUrl');
    }
    this.restUrl = trimmedUrl;
    this.restToken = (options.restToken ?? '').trim();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  }

  async sendCommand(args: readonly string[]): Promise<unknown> {
    const secrets = this.restToken ? [this.restToken] : [];
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.restToken) {
        headers.Authorization = `Bearer ${this.restToken}`;
      }
      const res = await this.fetchImpl(this.restUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(this.commandTimeoutMs),
      });
      const payload = (await res.json().catch(() => null)) as {
        result?: unknown;
        error?: unknown;
      } | null;

      if (!res.ok || (payload && typeof payload.error === 'string' && payload.error.length > 0)) {
        const detail =
          payload && typeof payload.error === 'string'
            ? payload.error
            : `HTTP ${res.status}`;
        throw new Error(`Upstash Redis REST error: ${sanitizeRedisError(detail, secrets)}`);
      }
      return payload?.result ?? null;
    } catch (err) {
      throw new Error(sanitizeRedisError(err, secrets));
    }
  }

  async ping(): Promise<string> {
    const res = await this.sendCommand(['PING']);
    return res == null ? 'PONG' : String(res);
  }

  async get(key: string): Promise<string | null> {
    const res = await this.sendCommand(['GET', key]);
    return res == null ? null : String(res);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<unknown> {
    if (ttlSeconds !== undefined && Number.isFinite(ttlSeconds) && ttlSeconds > 0) {
      return this.sendCommand([
        'SET',
        key,
        value,
        'EX',
        String(Math.max(1, Math.floor(ttlSeconds))),
      ]);
    }
    return this.sendCommand(['SET', key, value]);
  }

  async del(key: string): Promise<number> {
    const res = await this.sendCommand(['DEL', key]);
    return typeof res === 'number' ? res : Number(res ?? 0);
  }

  async mget(keys: readonly string[]): Promise<Array<string | null>> {
    if (keys.length === 0) return [];
    const res = await this.sendCommand(['MGET', ...keys]);
    if (!Array.isArray(res)) return [];
    return res.map((v) => (v == null ? null : String(v)));
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    if (members.length === 0) return 0;
    const res = await this.sendCommand(['SADD', key, ...members]);
    return typeof res === 'number' ? res : Number(res ?? 0);
  }

  async smembers(key: string): Promise<string[]> {
    const res = await this.sendCommand(['SMEMBERS', key]);
    if (!Array.isArray(res)) return [];
    return res.filter((v): v is string | number => v != null).map(String);
  }

  async keys(pattern: string): Promise<string[]> {
    const res = await this.sendCommand(['KEYS', pattern]);
    if (!Array.isArray(res)) return [];
    return res.filter((v): v is string | number => v != null).map(String);
  }

  async close(): Promise<void> {
    // Stateless HTTP client — nothing to close
  }
}

/**
 * Factory creating a `RedisLikeClient` from environment variables (`REDIS_URL` or
 * `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`), or `null` when unconfigured.
 */
export function createRedisClientFromEnv(
  options?: CreateRedisClientFromEnvOptions
): RedisLikeClient | null {
  const env = options?.env ?? process.env;
  const redisUrl = (options?.redisUrl ?? env.REDIS_URL ?? '').trim();
  if (redisUrl.length > 0) {
    return new Resp2RedisClient({
      url: redisUrl,
      commandTimeoutMs: options?.commandTimeoutMs,
      connectTimeoutMs: options?.connectTimeoutMs,
      rejectUnauthorized: options?.rejectUnauthorized,
    });
  }

  const upstashUrl = (options?.upstashRestUrl ?? env.UPSTASH_REDIS_REST_URL ?? '').trim();
  if (upstashUrl.length > 0) {
    const upstashToken = (options?.upstashRestToken ?? env.UPSTASH_REDIS_REST_TOKEN ?? '').trim();
    return new UpstashRestRedisClient({
      restUrl: upstashUrl,
      restToken: upstashToken,
      fetchImpl: options?.fetchImpl,
      commandTimeoutMs: options?.commandTimeoutMs,
    });
  }

  return null;
}
