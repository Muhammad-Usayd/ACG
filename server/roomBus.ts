import crypto from 'crypto';
import net from 'node:net';
import tls from 'node:tls';

export const INSTANCE_ID = crypto.randomUUID();

export type RoomBusHandler = (message: string) => void;

export interface RoomBus {
  readonly isDistributed: boolean;
  subscribe(channel: string, handler: RoomBusHandler): Promise<void>;
  unsubscribe(channel: string): Promise<void>;
  publish(channel: string, message: string): Promise<void>;
  close(): Promise<void>;
}

export function encodeRespCommand(args: string[]): Buffer {
  const chunks: Buffer[] = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const val = Buffer.from(arg, 'utf8');
    chunks.push(Buffer.from(`$${val.length}\r\n`, 'utf8'), val, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(chunks);
}

export type RespValue = string | number | null | RespValue[];

export class RespStreamParser {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): RespValue[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const results: RespValue[] = [];
    while (this.buf.length > 0) {
      const parsed = this.tryParseAt(0);
      if (!parsed) break;
      results.push(parsed.value);
      this.buf = this.buf.subarray(parsed.nextOffset);
    }
    return results;
  }

  private findCrlf(start: number): number {
    return this.buf.indexOf('\r\n', start, 'utf8');
  }

  private tryParseAt(offset: number): { value: RespValue; nextOffset: number } | null {
    if (offset >= this.buf.length) return null;
    const prefix = String.fromCharCode(this.buf[offset]);

    if (prefix === '+' || prefix === '-' || prefix === ':') {
      const end = this.findCrlf(offset + 1);
      if (end === -1) return null;
      const line = this.buf.subarray(offset + 1, end).toString('utf8');
      if (prefix === ':') {
        return { value: Number(line), nextOffset: end + 2 };
      }
      return { value: line, nextOffset: end + 2 };
    }

    if (prefix === '$') {
      const end = this.findCrlf(offset + 1);
      if (end === -1) return null;
      const len = Number(this.buf.subarray(offset + 1, end).toString('utf8'));
      if (len < 0) {
        return { value: null, nextOffset: end + 2 };
      }
      const dataStart = end + 2;
      const dataEnd = dataStart + len;
      if (this.buf.length < dataEnd + 2) return null;
      return {
        value: this.buf.subarray(dataStart, dataEnd).toString('utf8'),
        nextOffset: dataEnd + 2,
      };
    }

    if (prefix === '*') {
      const end = this.findCrlf(offset + 1);
      if (end === -1) return null;
      const count = Number(this.buf.subarray(offset + 1, end).toString('utf8'));
      if (count < 0) {
        return { value: null, nextOffset: end + 2 };
      }
      let cursor = end + 2;
      const items: RespValue[] = [];
      for (let i = 0; i < count; i++) {
        const item = this.tryParseAt(cursor);
        if (!item) return null;
        items.push(item.value);
        cursor = item.nextOffset;
      }
      return { value: items, nextOffset: cursor };
    }

    // Inline fallback
    const end = this.findCrlf(offset);
    if (end === -1) return null;
    return {
      value: this.buf.subarray(offset, end).toString('utf8'),
      nextOffset: end + 2,
    };
  }
}

class LocalRoomBus implements RoomBus {
  readonly isDistributed = false;
  async subscribe(): Promise<void> {}
  async unsubscribe(): Promise<void> {}
  async publish(): Promise<void> {}
  async close(): Promise<void> {}
}

interface ParsedRedisConfig {
  host: string;
  port: number;
  useTls: boolean;
  username: string | null;
  password: string | null;
  dbIndex: number;
}

function parseRedisUrl(rawUrl: string): ParsedRedisConfig | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      return null;
    }
    const useTls = parsed.protocol === 'rediss:';
    const host = parsed.hostname || '127.0.0.1';
    const port = parsed.port ? Number(parsed.port) : 6379;
    const username = parsed.username ? decodeURIComponent(parsed.username) : null;
    const password = parsed.password ? decodeURIComponent(parsed.password) : null;
    const dbStr = parsed.pathname.replace(/^\//, '').trim();
    const dbIndex = dbStr && /^\d+$/.test(dbStr) ? Number(dbStr) : 0;
    return { host, port, useTls, username, password, dbIndex };
  } catch {
    return null;
  }
}

class RedisRoomBus implements RoomBus {
  readonly isDistributed = true;
  private config: ParsedRedisConfig;
  private pubSock: net.Socket | tls.TLSSocket | null = null;
  private subSock: net.Socket | tls.TLSSocket | null = null;
  private listeners = new Map<string, Set<RoomBusHandler>>();
  private closed = false;
  private pubReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private subReconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(config: ParsedRedisConfig) {
    this.config = config;
    this.connectPub();
    this.connectSub();
  }

  private openSocket(): net.Socket | tls.TLSSocket {
    if (this.config.useTls) {
      return tls.connect({
        host: this.config.host,
        port: this.config.port,
        servername: this.config.host,
      });
    }
    return net.createConnection({
      host: this.config.host,
      port: this.config.port,
    });
  }

  private sendHandshake(sock: net.Socket | tls.TLSSocket, includeSelect: boolean): void {
    if (this.config.password) {
      if (this.config.username) {
        sock.write(encodeRespCommand(['AUTH', this.config.username, this.config.password]));
      } else {
        sock.write(encodeRespCommand(['AUTH', this.config.password]));
      }
    }
    if (includeSelect && this.config.dbIndex > 0) {
      sock.write(encodeRespCommand(['SELECT', String(this.config.dbIndex)]));
    }
  }

  private connectPub(): void {
    if (this.closed) return;
    const sock = this.openSocket();
    const parser = new RespStreamParser();
    this.pubSock = sock;

    const readyEvent = this.config.useTls ? 'secureConnect' : 'connect';
    sock.on(readyEvent, () => {
      this.sendHandshake(sock, true);
    });
    sock.on('data', (chunk: Buffer) => {
      parser.push(chunk);
    });
    sock.on('error', (err) => {
      if (!this.closed) {
        console.warn('Redis publish socket error:', err.message);
      }
    });
    sock.on('close', () => {
      if (this.pubSock === sock) this.pubSock = null;
      if (!this.closed && !this.pubReconnectTimer) {
        this.pubReconnectTimer = setTimeout(() => {
          this.pubReconnectTimer = null;
          this.connectPub();
        }, 1500);
        this.pubReconnectTimer.unref?.();
      }
    });
  }

  private connectSub(): void {
    if (this.closed) return;
    const sock = this.openSocket();
    const parser = new RespStreamParser();
    this.subSock = sock;

    const readyEvent = this.config.useTls ? 'secureConnect' : 'connect';
    sock.on(readyEvent, () => {
      this.sendHandshake(sock, false);
      const channels = Array.from(this.listeners.keys());
      if (channels.length > 0) {
        sock.write(encodeRespCommand(['SUBSCRIBE', ...channels]));
      }
    });
    sock.on('data', (chunk: Buffer) => {
      for (const frame of parser.push(chunk)) {
        if (!Array.isArray(frame) || frame.length < 3) continue;
        if (frame[0] === 'message' && typeof frame[1] === 'string' && typeof frame[2] === 'string') {
          const handlers = this.listeners.get(frame[1]);
          if (!handlers) continue;
          for (const handler of handlers) {
            try {
              handler(frame[2]);
            } catch (err) {
              console.error('RoomBus handler error:', err);
            }
          }
        }
      }
    });
    sock.on('error', (err) => {
      if (!this.closed) {
        console.warn('Redis subscribe socket error:', err.message);
      }
    });
    sock.on('close', () => {
      if (this.subSock === sock) this.subSock = null;
      if (!this.closed && !this.subReconnectTimer) {
        this.subReconnectTimer = setTimeout(() => {
          this.subReconnectTimer = null;
          this.connectSub();
        }, 1500);
        this.subReconnectTimer.unref?.();
      }
    });
  }

  async subscribe(channel: string, handler: RoomBusHandler): Promise<void> {
    let set = this.listeners.get(channel);
    const isNew = !set;
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(handler);
    if (isNew && this.subSock && !this.subSock.destroyed) {
      this.subSock.write(encodeRespCommand(['SUBSCRIBE', channel]));
    }
  }

  async unsubscribe(channel: string): Promise<void> {
    if (!this.listeners.has(channel)) return;
    this.listeners.delete(channel);
    if (this.subSock && !this.subSock.destroyed) {
      this.subSock.write(encodeRespCommand(['UNSUBSCRIBE', channel]));
    }
  }

  async publish(channel: string, message: string): Promise<void> {
    if (this.closed || !this.pubSock || this.pubSock.destroyed) return;
    this.pubSock.write(encodeRespCommand(['PUBLISH', channel, message]));
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.pubReconnectTimer) {
      clearTimeout(this.pubReconnectTimer);
      this.pubReconnectTimer = null;
    }
    if (this.subReconnectTimer) {
      clearTimeout(this.subReconnectTimer);
      this.subReconnectTimer = null;
    }
    this.listeners.clear();
    try {
      this.pubSock?.end();
      this.pubSock?.destroy();
    } catch {
      // ignore
    }
    try {
      this.subSock?.end();
      this.subSock?.destroy();
    } catch {
      // ignore
    }
    this.pubSock = null;
    this.subSock = null;
  }
}

export function createRoomBus(redisUrl = process.env.REDIS_URL?.trim()): RoomBus {
  if (!redisUrl) {
    return new LocalRoomBus();
  }
  const config = parseRedisUrl(redisUrl);
  if (!config) {
    console.warn('Invalid REDIS_URL provided; falling back to single-instance room bus.');
    return new LocalRoomBus();
  }
  console.log(`Multiplayer room bus initialized (Redis ${config.host}:${config.port}).`);
  return new RedisRoomBus(config);
}
