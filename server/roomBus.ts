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

export interface ParsedRespFrame {
  value: RespValue;
  isError: boolean;
}

export class RespStreamParser {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): RespValue[] {
    return this.pushFrames(chunk).map((frame) => frame.value);
  }

  pushFrames(chunk: Buffer): ParsedRespFrame[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const results: ParsedRespFrame[] = [];
    while (this.buf.length > 0) {
      const parsed = this.tryParseAt(0);
      if (!parsed) break;
      results.push({ value: parsed.value, isError: parsed.isError });
      this.buf = this.buf.subarray(parsed.nextOffset);
    }
    return results;
  }

  private findCrlf(start: number): number {
    return this.buf.indexOf('\r\n', start, 'utf8');
  }

  private tryParseAt(
    offset: number
  ): { value: RespValue; isError: boolean; nextOffset: number } | null {
    if (offset >= this.buf.length) return null;
    const prefix = String.fromCharCode(this.buf[offset]);

    if (prefix === '+' || prefix === '-' || prefix === ':') {
      const end = this.findCrlf(offset + 1);
      if (end === -1) return null;
      const line = this.buf.subarray(offset + 1, end).toString('utf8');
      if (prefix === ':') {
        return { value: Number(line), isError: false, nextOffset: end + 2 };
      }
      return { value: line, isError: prefix === '-', nextOffset: end + 2 };
    }

    if (prefix === '$') {
      const end = this.findCrlf(offset + 1);
      if (end === -1) return null;
      const len = Number(this.buf.subarray(offset + 1, end).toString('utf8'));
      if (len < 0) {
        return { value: null, isError: false, nextOffset: end + 2 };
      }
      const dataStart = end + 2;
      const dataEnd = dataStart + len;
      if (this.buf.length < dataEnd + 2) return null;
      return {
        value: this.buf.subarray(dataStart, dataEnd).toString('utf8'),
        isError: false,
        nextOffset: dataEnd + 2,
      };
    }

    if (prefix === '*') {
      const end = this.findCrlf(offset + 1);
      if (end === -1) return null;
      const count = Number(this.buf.subarray(offset + 1, end).toString('utf8'));
      if (count < 0) {
        return { value: null, isError: false, nextOffset: end + 2 };
      }
      let cursor = end + 2;
      const items: RespValue[] = [];
      for (let i = 0; i < count; i++) {
        const item = this.tryParseAt(cursor);
        if (!item) return null;
        items.push(item.value);
        cursor = item.nextOffset;
      }
      return { value: items, isError: false, nextOffset: cursor };
    }

    // Inline fallback
    const end = this.findCrlf(offset);
    if (end === -1) return null;
    return {
      value: this.buf.subarray(offset, end).toString('utf8'),
      isError: false,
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

const MAX_PUB_QUEUE_SIZE = 256;

class RedisRoomBus implements RoomBus {
  readonly isDistributed = true;
  private config: ParsedRedisConfig;
  private pubSock: net.Socket | tls.TLSSocket | null = null;
  private subSock: net.Socket | tls.TLSSocket | null = null;
  private pubReady = false;
  private subReady = false;
  private pubQueue: Buffer[] = [];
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

  private sendAuth(sock: net.Socket | tls.TLSSocket): void {
    if (!this.config.password) return;
    if (this.config.username) {
      sock.write(encodeRespCommand(['AUTH', this.config.username, this.config.password]));
    } else {
      sock.write(encodeRespCommand(['AUTH', this.config.password]));
    }
  }

  private enqueuePubFrame(frame: Buffer): void {
    if (this.pubQueue.length >= MAX_PUB_QUEUE_SIZE) {
      this.pubQueue.shift();
    }
    this.pubQueue.push(frame);
  }

  private flushPubQueue(): void {
    if (!this.pubReady || !this.pubSock || this.pubSock.destroyed) return;
    while (this.pubQueue.length > 0 && !this.pubSock.destroyed) {
      const next = this.pubQueue.shift();
      if (next) {
        this.pubSock.write(next);
      }
    }
  }

  private connectPub(): void {
    if (this.closed) return;
    this.pubReady = false;
    const sock = this.openSocket();
    const parser = new RespStreamParser();
    this.pubSock = sock;
    let stage: 'auth' | 'select' | 'ready' = 'auth';

    const markReady = () => {
      if (this.pubSock !== sock || this.closed || sock.destroyed) return;
      stage = 'ready';
      this.pubReady = true;
      this.flushPubQueue();
    };

    const readyEvent = this.config.useTls ? 'secureConnect' : 'connect';
    sock.on(readyEvent, () => {
      if (this.config.password) {
        stage = 'auth';
        this.sendAuth(sock);
      } else if (this.config.dbIndex > 0) {
        stage = 'select';
        sock.write(encodeRespCommand(['SELECT', String(this.config.dbIndex)]));
      } else {
        markReady();
      }
    });
    sock.on('data', (chunk: Buffer) => {
      for (const frame of parser.pushFrames(chunk)) {
        if (stage === 'auth') {
          if (frame.isError || frame.value !== 'OK') {
            if (!this.closed) {
              console.warn('Redis publish AUTH failed:', String(frame.value ?? 'unknown error'));
            }
            sock.destroy();
            return;
          }
          if (this.config.dbIndex > 0) {
            stage = 'select';
            sock.write(encodeRespCommand(['SELECT', String(this.config.dbIndex)]));
          } else {
            markReady();
          }
          continue;
        }
        if (stage === 'select') {
          if (frame.isError || frame.value !== 'OK') {
            if (!this.closed) {
              console.warn('Redis publish SELECT failed:', String(frame.value ?? 'unknown error'));
            }
            sock.destroy();
            return;
          }
          markReady();
        }
      }
    });
    sock.on('error', (err) => {
      if (!this.closed) {
        console.warn('Redis publish socket error:', err.message);
      }
    });
    sock.on('close', () => {
      if (this.pubSock === sock) {
        this.pubSock = null;
        this.pubReady = false;
      }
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
    this.subReady = false;
    const sock = this.openSocket();
    const parser = new RespStreamParser();
    this.subSock = sock;
    let awaitingAuth = Boolean(this.config.password);

    const activateSubscriptions = () => {
      if (this.subSock !== sock || this.closed || sock.destroyed) return;
      this.subReady = true;
      const channels = Array.from(this.listeners.keys());
      if (channels.length > 0) {
        sock.write(encodeRespCommand(['SUBSCRIBE', ...channels]));
      }
    };

    const readyEvent = this.config.useTls ? 'secureConnect' : 'connect';
    sock.on(readyEvent, () => {
      if (awaitingAuth) {
        this.sendAuth(sock);
      } else {
        activateSubscriptions();
      }
    });
    sock.on('data', (chunk: Buffer) => {
      for (const parsed of parser.pushFrames(chunk)) {
        if (awaitingAuth) {
          if (parsed.isError || parsed.value !== 'OK') {
            if (!this.closed) {
              console.warn('Redis subscribe AUTH failed:', String(parsed.value ?? 'unknown error'));
            }
            sock.destroy();
            return;
          }
          awaitingAuth = false;
          activateSubscriptions();
          continue;
        }
        const frame = parsed.value;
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
      if (this.subSock === sock) {
        this.subSock = null;
        this.subReady = false;
      }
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
    if (isNew && this.subReady && this.subSock && !this.subSock.destroyed) {
      this.subSock.write(encodeRespCommand(['SUBSCRIBE', channel]));
    }
  }

  async unsubscribe(channel: string): Promise<void> {
    if (!this.listeners.has(channel)) return;
    this.listeners.delete(channel);
    if (this.subReady && this.subSock && !this.subSock.destroyed) {
      this.subSock.write(encodeRespCommand(['UNSUBSCRIBE', channel]));
    }
  }

  async publish(channel: string, message: string): Promise<void> {
    if (this.closed) return;
    const encoded = encodeRespCommand(['PUBLISH', channel, message]);
    if (!this.pubReady || !this.pubSock || this.pubSock.destroyed) {
      this.enqueuePubFrame(encoded);
      if ((!this.pubSock || this.pubSock.destroyed) && !this.pubReconnectTimer) {
        this.connectPub();
      }
      return;
    }
    this.pubSock.write(encoded);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pubReady = false;
    this.subReady = false;
    this.pubQueue = [];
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
