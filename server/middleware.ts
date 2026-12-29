import cors, { type CorsOptionsDelegate } from 'cors';
import type { NextFunction, Request, Response } from 'express';
import {
  ipKeyGenerator,
  rateLimit,
  type ClientRateLimitInfo,
  type IncrementResponse,
  type Options,
  type Store,
} from 'express-rate-limit';
import helmet from 'helmet';
import zlib from 'node:zlib';
import {
  type AuthenticatedRequest,
  ScryptBusyError,
  extractSessionCookie,
  isOriginAllowed,
  normalizeOrigin,
  verifyCookieCsrf,
} from './auth.ts';
import {
  decrementRateLimitHit,
  deleteAccountLockoutState,
  getAccountLockoutState,
  getActiveSoloRun,
  getRateLimitHit,
  incrementRateLimitHit,
  initDb,
  resetRateLimitKey,
  startMaintenancePruning,
  upsertAccountLockoutState,
  upsertActiveSoloRun,
} from './db.ts';
import { AVATAR_PRESETS, isValidAvatarValue } from '../src/game/avatars.ts';

const AVATAR_PRESET_MAP = new Map(AVATAR_PRESETS.map((p) => [p.id, p.dataUrl]));
const JSON_COMPRESS_MIN_BYTES = 1024;
const JSON_COMPRESS_MAX_BYTES = 512 * 1024;
const MAX_AVATAR_DIMENSION_PX = 512;
const DB_RETRY_BASE_MS = 5_000;
const DB_RETRY_MAX_MS = 30_000;

const MAX_ACTIVE_SOLO_RUNS = 10_000;
const activeSoloRuns = new Map<number, { nonce: string; startedAt: number; expiresAt: number }>();

export function cacheActiveSoloRun(
  userId: number,
  nonce: string,
  startedAt: number,
  expiresAt: number
): void {
  const now = Date.now();
  const current = activeSoloRuns.get(userId);
  if (current && current.expiresAt > now && startedAt < current.startedAt) {
    return;
  }
  if (activeSoloRuns.size >= MAX_ACTIVE_SOLO_RUNS && !activeSoloRuns.has(userId)) {
    for (const [uid, entry] of activeSoloRuns.entries()) {
      if (entry.expiresAt <= now) activeSoloRuns.delete(uid);
    }
    if (activeSoloRuns.size >= MAX_ACTIVE_SOLO_RUNS) {
      const oldest = activeSoloRuns.keys().next().value;
      if (oldest !== undefined) activeSoloRuns.delete(oldest);
    }
  }
  activeSoloRuns.delete(userId);
  activeSoloRuns.set(userId, { nonce, startedAt, expiresAt });
}

export function clearCachedActiveSoloRun(userId: number): void {
  activeSoloRuns.delete(userId);
}

export async function trackActiveSoloRun(
  userId: number,
  nonce: string,
  startedAt: number,
  expiresAt: number
): Promise<void> {
  cacheActiveSoloRun(userId, nonce, startedAt, expiresAt);
  await upsertActiveSoloRun(userId, nonce, startedAt, expiresAt);
}

export async function isActiveSoloRunNonce(userId: number, nonce: string): Promise<boolean> {
  const now = Date.now();
  const entry = activeSoloRuns.get(userId);
  if (entry) {
    if (entry.expiresAt <= now) {
      activeSoloRuns.delete(userId);
    } else if (entry.nonce === nonce) {
      return true;
    }
  }

  const stored = await getActiveSoloRun(userId);
  if (!stored) {
    activeSoloRuns.delete(userId);
    return false;
  }
  activeSoloRuns.delete(userId);
  activeSoloRuns.set(userId, stored);
  return stored.nonce === nonce;
}

const ACCOUNT_BACKOFF_WINDOW_MS = 15 * 60_000;
const ACCOUNT_BACKOFF_FREE_ATTEMPTS = 5;
const ACCOUNT_BACKOFF_MAX_MS = 5 * 60_000;
const MAX_ACCOUNT_BACKOFF_ENTRIES = 10_000;

interface AccountFailureState {
  count: number;
  lastFailedAt: number;
  blockedUntil: number;
}
const accountFailureMap = new Map<string, AccountFailureState>();

function setAccountFailureCache(key: string, state: AccountFailureState, now: number): void {
  if (accountFailureMap.size >= MAX_ACCOUNT_BACKOFF_ENTRIES && !accountFailureMap.has(key)) {
    for (const [k, v] of accountFailureMap.entries()) {
      if (now - v.lastFailedAt >= ACCOUNT_BACKOFF_WINDOW_MS && now >= v.blockedUntil) {
        accountFailureMap.delete(k);
      }
    }
    if (accountFailureMap.size >= MAX_ACCOUNT_BACKOFF_ENTRIES) {
      const oldest = accountFailureMap.keys().next().value;
      if (oldest !== undefined) accountFailureMap.delete(oldest);
    }
  }
  accountFailureMap.delete(key);
  accountFailureMap.set(key, state);
}

export async function getAccountLockRemainingMs(key: string, now = Date.now()): Promise<number> {
  let entry = accountFailureMap.get(key);
  if (!entry) {
    const stored = await getAccountLockoutState(key);
    if (stored) {
      setAccountFailureCache(key, stored, now);
      entry = stored;
    }
  }
  if (!entry) return 0;
  if (now - entry.lastFailedAt >= ACCOUNT_BACKOFF_WINDOW_MS && now >= entry.blockedUntil) {
    accountFailureMap.delete(key);
    void deleteAccountLockoutState(key).catch(() => {});
    return 0;
  }
  return entry.blockedUntil > now ? entry.blockedUntil - now : 0;
}

export async function recordAccountFailure(key: string, now = Date.now()): Promise<void> {
  let prev = accountFailureMap.get(key);
  if (!prev) {
    const stored = await getAccountLockoutState(key);
    if (stored) prev = stored;
  }
  const count =
    prev && now - prev.lastFailedAt < ACCOUNT_BACKOFF_WINDOW_MS ? prev.count + 1 : 1;
  let blockedUntil = 0;
  if (count >= ACCOUNT_BACKOFF_FREE_ATTEMPTS) {
    const exponent = count - ACCOUNT_BACKOFF_FREE_ATTEMPTS;
    const delayMs = Math.min(ACCOUNT_BACKOFF_MAX_MS, 2_000 * Math.pow(2, exponent));
    blockedUntil = now + delayMs;
  }
  setAccountFailureCache(key, { count, lastFailedAt: now, blockedUntil }, now);
  await upsertAccountLockoutState(key, count, now, blockedUntil);
}

export async function clearAccountFailures(key: string): Promise<void> {
  accountFailureMap.delete(key);
  await deleteAccountLockoutState(key);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function isValidPngBuffer(buf: Buffer): boolean {
  if (buf.length < 33) return false;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return false;
  }

  let offset = 8;
  let chunkIndex = 0;
  let hasIdat = false;
  let hasIend = false;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    if (length > buf.length - offset - 12) return false;
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    if (!/^[A-Za-z]{4}$/.test(type)) return false;

    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd));
    if (actualCrc !== expectedCrc) return false;

    if (chunkIndex === 0) {
      if (type !== 'IHDR' || length !== 13) return false;
      const width = buf.readUInt32BE(dataStart);
      const height = buf.readUInt32BE(dataStart + 4);
      const bitDepth = buf[dataStart + 8];
      const colorType = buf[dataStart + 9];
      if (width < 1 || width > MAX_AVATAR_DIMENSION_PX) return false;
      if (height < 1 || height > MAX_AVATAR_DIMENSION_PX) return false;
      if (![1, 2, 4, 8, 16].includes(bitDepth)) return false;
      if (![0, 2, 3, 4, 6].includes(colorType)) return false;
    } else if (type === 'IHDR') {
      return false;
    }

    if (type === 'IDAT') hasIdat = true;
    offset = dataEnd + 4;
    chunkIndex += 1;

    if (type === 'IEND') {
      if (length !== 0) return false;
      hasIend = true;
      break;
    }
  }

  return hasIdat && hasIend && offset === buf.length;
}

function isValidJpegBuffer(buf: Buffer): boolean {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return false;
  let offset = 2;
  let foundDimensions = false;

  while (offset + 1 < buf.length) {
    if (buf[offset] !== 0xff) return false;
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) return false;

    const marker = buf[offset];
    offset += 1;

    if (marker === 0xd9) break;
    if (marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;

    if (offset + 2 > buf.length) return false;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) return false;

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (segLen < 7) return false;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width < 1 || width > MAX_AVATAR_DIMENSION_PX) return false;
      if (height < 1 || height > MAX_AVATAR_DIMENSION_PX) return false;
      foundDimensions = true;
    }

    offset += segLen;
  }

  return foundDimensions;
}

function isValidWebpBuffer(buf: Buffer): boolean {
  if (buf.length < 20) return false;
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF') return false;
  if (buf.subarray(8, 12).toString('ascii') !== 'WEBP') return false;

  const riffSize = buf.readUInt32LE(4);
  if (riffSize + 8 > buf.length || riffSize + 8 < 20) return false;

  const chunkType = buf.subarray(12, 16).toString('ascii');
  const chunkSize = buf.readUInt32LE(16);
  const dataOffset = 20;
  if (chunkSize > buf.length - dataOffset) return false;

  let width = 0;
  let height = 0;

  if (chunkType === 'VP8X') {
    if (chunkSize < 10) return false;
    width = 1 + (buf[dataOffset + 4] | (buf[dataOffset + 5] << 8) | (buf[dataOffset + 6] << 16));
    height = 1 + (buf[dataOffset + 7] | (buf[dataOffset + 8] << 8) | (buf[dataOffset + 9] << 16));
  } else if (chunkType === 'VP8L') {
    if (chunkSize < 5 || buf[dataOffset] !== 0x2f) return false;
    const b1 = buf[dataOffset + 1];
    const b2 = buf[dataOffset + 2];
    const b3 = buf[dataOffset + 3];
    const b4 = buf[dataOffset + 4];
    width = 1 + (((b2 & 0x3f) << 8) | b1);
    height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
  } else if (chunkType === 'VP8 ') {
    if (chunkSize < 10) return false;
    if (buf[dataOffset + 3] !== 0x9d || buf[dataOffset + 4] !== 0x01 || buf[dataOffset + 5] !== 0x2a) {
      return false;
    }
    width = buf.readUInt16LE(dataOffset + 6) & 0x3fff;
    height = buf.readUInt16LE(dataOffset + 8) & 0x3fff;
  } else {
    return false;
  }

  return (
    width >= 1 &&
    width <= MAX_AVATAR_DIMENSION_PX &&
    height >= 1 &&
    height <= MAX_AVATAR_DIMENSION_PX
  );
}

function hasValidImageStructure(mime: string, buf: Buffer): boolean {
  if (mime === 'png') return isValidPngBuffer(buf);
  if (mime === 'jpeg') return isValidJpegBuffer(buf);
  if (mime === 'webp') return isValidWebpBuffer(buf);
  return false;
}

export function isValidAvatarWithStructure(raw: unknown): boolean {
  if (!isValidAvatarValue(raw)) return false;
  if (raw === null || raw === undefined || raw === '') return true;
  if (typeof raw !== 'string') return false;
  if (AVATAR_PRESET_MAP.has(raw)) return true;

  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(raw);
  if (!match) return false;
  try {
    const decoded = Buffer.from(match[2], 'base64');
    return decoded.length > 0 && hasValidImageStructure(match[1], decoded);
  } catch {
    return false;
  }
}

export function decodeAvatarToBytes(avatar: string): { contentType: string; body: Buffer } | null {
  const presetDataUrl = AVATAR_PRESET_MAP.get(avatar);
  if (presetDataUrl) {
    const svgPrefix = 'data:image/svg+xml;utf8,';
    if (presetDataUrl.startsWith(svgPrefix)) {
      return {
        contentType: 'image/svg+xml; charset=utf-8',
        body: Buffer.from(decodeURIComponent(presetDataUrl.slice(svgPrefix.length)), 'utf8'),
      };
    }
  }
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(avatar);
  if (!match) return null;
  try {
    const body = Buffer.from(match[2], 'base64');
    if (!hasValidImageStructure(match[1], body)) return null;
    return {
      contentType: `image/${match[1]}`,
      body,
    };
  } catch {
    return null;
  }
}

export function buildFrameAncestorsDirective(isProduction: boolean): string[] {
  const raw = process.env.ALLOWED_FRAME_ANCESTORS?.trim();
  if (!raw) return ["'none'"];
  const valid: string[] = [];
  for (const part of raw.split(',')) {
    const normalized = normalizeOrigin(part);
    if (!normalized) continue;
    if (isProduction && !normalized.startsWith('https://')) continue;
    valid.push(normalized);
  }
  return valid.length > 0 ? Array.from(new Set(valid)) : ["'none'"];
}

export function createHelmetMiddleware(isProduction: boolean, allowedOrigins: Set<string>) {
  const wsAllowedOrigins = Array.from(allowedOrigins)
    .map((origin) => {
      if (origin.startsWith('https://')) return `wss://${origin.slice('https://'.length)}`;
      if (origin.startsWith('http://')) return `ws://${origin.slice('http://'.length)}`;
      return '';
    })
    .filter(Boolean);
  const frameAncestors = buildFrameAncestorsDirective(isProduction);
  const denyFraming = frameAncestors.length === 1 && frameAncestors[0] === "'none'";

  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: isProduction
          ? ["'self'"]
          : ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'", ...allowedOrigins, ...wsAllowedOrigins],
        frameAncestors,
        upgradeInsecureRequests: isProduction ? [] : null,
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    frameguard: denyFraming ? { action: 'deny' } : false,
  });
}

export function createCorsMiddleware(allowedOrigins: Set<string>) {
  const corsOptionsDelegate: CorsOptionsDelegate<Request> = (req, callback) => {
    const origin = req.headers.origin;
    if (!origin) {
      callback(null, {
        origin: false,
        credentials: false,
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
      });
      return;
    }
    const allowed = isOriginAllowed(origin, req.headers.host, allowedOrigins, req.secure);
    callback(null, {
      origin: allowed,
      credentials: true,
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    });
  };
  return cors(corsOptionsDelegate);
}

export function compressJsonMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.path.startsWith('/auth/')) {
    next();
    return;
  }
  const originalJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.headersSent || req.method === 'HEAD') {
      return originalJson(body);
    }
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (!acceptEncoding) {
      return originalJson(body);
    }
    let payload: Buffer;
    try {
      payload = Buffer.from(JSON.stringify(body), 'utf8');
    } catch {
      return originalJson(body);
    }
    if (payload.length < JSON_COMPRESS_MIN_BYTES || payload.length > JSON_COMPRESS_MAX_BYTES) {
      return originalJson(body);
    }

    res.vary('Accept-Encoding');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    if (/\bbr\b/i.test(acceptEncoding)) {
      zlib.brotliCompress(
        payload,
        { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 2 } },
        (err, compressed) => {
          if (err || res.headersSent) {
            if (!res.headersSent) {
              res.setHeader('Content-Length', String(payload.length));
              res.end(payload);
            }
            return;
          }
          res.setHeader('Content-Encoding', 'br');
          res.setHeader('Content-Length', String(compressed.length));
          res.end(compressed);
        }
      );
      return res;
    }

    if (/\bgzip\b/i.test(acceptEncoding)) {
      zlib.gzip(payload, { level: 3 }, (err, compressed) => {
        if (err || res.headersSent) {
          if (!res.headersSent) {
            res.setHeader('Content-Length', String(payload.length));
            res.end(payload);
          }
          return;
        }
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', String(compressed.length));
        res.end(compressed);
      });
      return res;
    }

    res.setHeader('Content-Length', String(payload.length));
    res.end(payload);
    return res;
  }) as Response['json'];
  next();
}

export function handleScryptBusy(err: unknown, res: Response): boolean {
  if (err instanceof ScryptBusyError || (err as { status?: number })?.status === 503) {
    res.status(503).json({ error: 'Authentication service is busy. Please try again shortly.' });
    return true;
  }
  return false;
}

const MAX_RATE_FALLBACK_ENTRIES = 10_000;

export class DbRateLimitStore implements Store {
  readonly prefix: string;
  readonly localKeys = false;
  private windowMs = 60_000;
  private fallbackHits = new Map<string, { hits: number; resetAt: number }>();

  constructor(prefix: string) {
    this.prefix = prefix;
  }

  init(options: Options): void {
    this.windowMs = Math.max(1000, options.windowMs);
  }

  private fullKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  private fallbackIncrement(fullKey: string, now: number): IncrementResponse {
    const existing = this.fallbackHits.get(fullKey);
    if (existing && existing.resetAt > now) {
      existing.hits += 1;
      return { totalHits: existing.hits, resetTime: new Date(existing.resetAt) };
    }
    if (this.fallbackHits.size >= MAX_RATE_FALLBACK_ENTRIES) {
      for (const [k, v] of this.fallbackHits.entries()) {
        if (v.resetAt <= now) this.fallbackHits.delete(k);
      }
      if (this.fallbackHits.size >= MAX_RATE_FALLBACK_ENTRIES) {
        const oldest = this.fallbackHits.keys().next().value;
        if (oldest !== undefined) this.fallbackHits.delete(oldest);
      }
    }
    const resetAt = now + this.windowMs;
    this.fallbackHits.set(fullKey, { hits: 1, resetAt });
    return { totalHits: 1, resetTime: new Date(resetAt) };
  }

  async get(key: string): Promise<ClientRateLimitInfo | undefined> {
    const now = Date.now();
    const fk = this.fullKey(key);
    try {
      const hit = await getRateLimitHit(fk, now);
      if (!hit) return undefined;
      return { totalHits: hit.hits, resetTime: new Date(hit.resetAt) };
    } catch {
      const fb = this.fallbackHits.get(fk);
      if (!fb || fb.resetAt <= now) return undefined;
      return { totalHits: fb.hits, resetTime: new Date(fb.resetAt) };
    }
  }

  async increment(key: string): Promise<IncrementResponse> {
    const now = Date.now();
    const fk = this.fullKey(key);
    try {
      const res = await incrementRateLimitHit(fk, this.windowMs, now);
      return { totalHits: res.hits, resetTime: new Date(res.resetAt) };
    } catch {
      return this.fallbackIncrement(fk, now);
    }
  }

  async decrement(key: string): Promise<void> {
    const now = Date.now();
    const fk = this.fullKey(key);
    const fb = this.fallbackHits.get(fk);
    if (fb && fb.resetAt > now) {
      fb.hits = Math.max(0, fb.hits - 1);
    }
    try {
      await decrementRateLimitHit(fk, now);
    } catch {
      // ignore fallback cleanup error
    }
  }

  async resetKey(key: string): Promise<void> {
    const fk = this.fullKey(key);
    this.fallbackHits.delete(fk);
    try {
      await resetRateLimitKey(fk);
    } catch {
      // ignore fallback cleanup error
    }
  }

  resetAll(): void {
    this.fallbackHits.clear();
  }
}

export const apiLimiter = rateLimit({
  windowMs: 60_000,
  limit: 180,
  standardHeaders: true,
  legacyHeaders: false,
  store: new DbRateLimitStore('rl:api:'),
  skip: (req) => req.path === '/health' || req.path.startsWith('/avatars/'),
  message: { error: 'Too many requests. Please slow down and try again shortly.' },
});

export const avatarLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  store: new DbRateLimitStore('rl:avatar:'),
  message: { error: 'Too many avatar requests. Please slow down.' },
});

export const leaderboardLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  store: new DbRateLimitStore('rl:lb:'),
  message: { error: 'Too many leaderboard requests. Please slow down.' },
});

export const roomLookupLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new DbRateLimitStore('rl:room:'),
  message: { error: 'Too many room lookups. Please slow down.' },
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 15,
  standardHeaders: true,
  legacyHeaders: false,
  store: new DbRateLimitStore('rl:auth:'),
  message: { error: 'Too many sign-in attempts. Please wait a few minutes.' },
});

export const profileLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new DbRateLimitStore('rl:profile:'),
  message: { error: 'Too many profile updates. Please wait a few minutes.' },
});

export const runActionLimiter = rateLimit({
  windowMs: 5 * 60_000,
  limit: 40,
  standardHeaders: true,
  legacyHeaders: false,
  store: new DbRateLimitStore('rl:run:'),
  message: { error: 'Too many run submissions. Please wait a moment.', code: 'RATE_LIMITED' },
});

export const suspiciousRunLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: 18,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  store: new DbRateLimitStore('rl:runfail:'),
  keyGenerator: (req) => {
    const authReq = req as AuthenticatedRequest;
    if (authReq.user?.id) {
      return `u:${authReq.user.id}`;
    }
    return `ip:${ipKeyGenerator(req.ip || '127.0.0.1')}`;
  },
  message: {
    error: 'Too many rejected run submissions. Please wait a few minutes before retrying.',
    code: 'RATE_LIMITED',
  },
});

export function createEnsureDbInit(): () => Promise<boolean> {
  let dbReady = false;
  let dbInitInFlight: Promise<void> | null = null;
  let dbRetryDelayMs = DB_RETRY_BASE_MS;
  let dbNextRetryAt = 0;

  return async () => {
    if (dbReady) return true;
    const now = Date.now();
    if (!dbInitInFlight && now < dbNextRetryAt) {
      return false;
    }
    if (!dbInitInFlight) {
      dbInitInFlight = initDb()
        .then(() => {
          dbReady = true;
          dbRetryDelayMs = DB_RETRY_BASE_MS;
          dbNextRetryAt = 0;
          startMaintenancePruning();
        })
        .catch((err) => {
          console.error('Database initialization failed:', err);
          dbNextRetryAt = Date.now() + dbRetryDelayMs;
          dbRetryDelayMs = Math.min(DB_RETRY_MAX_MS, dbRetryDelayMs * 2);
        })
        .finally(() => {
          dbInitInFlight = null;
        });
    }
    await dbInitInFlight;
    return dbReady;
  };
}

export function createCsrfMiddleware(allowedOrigins: Set<string>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const isMutation =
      req.method === 'POST' ||
      req.method === 'PUT' ||
      req.method === 'PATCH' ||
      req.method === 'DELETE';
    if (isMutation && extractSessionCookie(req) && !verifyCookieCsrf(req, allowedOrigins)) {
      res.status(403).json({ error: 'Cross-origin request rejected.', code: 'CSRF_REJECTED' });
      return;
    }
    next();
  };
}

export function jsonErrorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const e = err as { type?: string; status?: number; statusCode?: number };
  const status = e?.status ?? e?.statusCode ?? 500;
  if (res.headersSent) return;

  if (e?.type === 'entity.too.large' || status === 413) {
    res.status(413).json({ error: 'Request payload is too large.' });
    return;
  }
  if (err instanceof SyntaxError && (e?.type === 'entity.parse.failed' || status === 400)) {
    res.status(400).json({ error: 'Malformed JSON request body.' });
    return;
  }
  if (handleScryptBusy(err, res)) return;

  console.error('Unhandled Express error:', req.method, req.path, err);
  if (req.path.startsWith('/api/')) {
    res.status(500).json({ error: 'Unexpected server error.' });
    return;
  }
  res.status(500).type('text/plain').send('Internal Server Error');
}
