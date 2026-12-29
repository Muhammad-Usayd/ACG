import './server/env.ts';
import cors, { type CorsOptionsDelegate } from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import http from 'http';
import path from 'path';
import zlib from 'node:zlib';
import {
  AuthenticatedRequest,
  ScryptBusyError,
  buildAllowedOrigins,
  clearSessionCookie,
  createPersistentSession,
  extractBearerToken,
  extractSessionCookie,
  getMaxRunDurationMs,
  hashPassword,
  hashRunMetrics,
  hashSessionId,
  invalidateTokenVersionCache,
  isOriginAllowed,
  normalizeOrigin,
  optionalAuth,
  requireAuth,
  resolveTrustProxySetting,
  revokeSessionId,
  setSessionCookie,
  signAuthToken,
  signRunToken,
  validateGhostReplayConsistency,
  validatePassword,
  validateRunMetrics,
  validateUsername,
  verifyCookieCsrf,
  verifyDummyPassword,
  verifyPassword,
  verifyRunToken,
} from './server/auth.ts';
import {
  clearActiveSoloRun,
  consumeRunNonce,
  createUser,
  deleteSessionByHash,
  extractCloudGarage,
  findUserById,
  findUserByUsernameLower,
  formatPublicAvatar,
  getActiveSoloRun,
  getFullUserPayload,
  getLeaderboardData,
  getTopGhostReplay,
  getUserAvatarRecord,
  getUserGrandmasterSummary,
  incrementTokenVersion,
  initDb,
  insertScore,
  purchaseUserUpgrade,
  saveUserGarageCosmetics,
  saveUserSettings,
  settleUserRun,
  startMaintenancePruning,
  stopMaintenancePruning,
  unlockUserCar,
  updateUserProfile,
  upsertActiveSoloRun,
} from './server/db.ts';
import {
  attachMultiplayerWebSocket,
  closeMultiplayerWebSocket,
  disconnectSessionSockets,
  disconnectUserSockets,
  roomExists,
  updateConnectedUserProfile,
  verifyMultiplayerRun,
} from './server/rooms.ts';
import { AVATAR_PRESETS, isValidAvatarValue } from './src/game/avatars.ts';
import {
  DEFAULT_CAR_UPGRADES,
  GhostSample,
  SoloGameMode,
  UpgradeKey,
  VALID_GAME_MODES,
  sanitizeGarageState,
  sanitizeGhostSamples,
  sanitizeUpgrades,
} from './src/game/progression.ts';
import { CAR_CLASSES, CarCustomization, VALID_CAR_IDS } from './src/game/vehicles.ts';

const isProduction = process.env.NODE_ENV === 'production';
const rawPort = isProduction ? process.env.PORT : process.env.DEFAULT_APP_PORT;
const parsedPort = Number(rawPort || 3000);
const PORT = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 3000;
const VALID_CLASS_FILTERS = new Set(CAR_CLASSES.map((c) => `class:${c.id}`));
const VALID_MODE_FILTERS = new Set(['all', 'classic', 'blitz', 'endless', 'hardcore', 'multiplayer']);
const AVATAR_PRESET_MAP = new Map(AVATAR_PRESETS.map((p) => [p.id, p.dataUrl]));
const JSON_COMPRESS_MIN_BYTES = 1024;
const JSON_COMPRESS_MAX_BYTES = 512 * 1024;
const MAX_AVATAR_DIMENSION_PX = 512;
const DB_RETRY_BASE_MS = 5_000;
const DB_RETRY_MAX_MS = 30_000;

// Enforce 1 active solo run token per user (L1 memory cache backed by active_solo_runs table).
const MAX_ACTIVE_SOLO_RUNS = 10_000;
const activeSoloRuns = new Map<number, { nonce: string; startedAt: number; expiresAt: number }>();

function cacheActiveSoloRun(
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

async function trackActiveSoloRun(
  userId: number,
  nonce: string,
  startedAt: number,
  expiresAt: number
): Promise<void> {
  cacheActiveSoloRun(userId, nonce, startedAt, expiresAt);
  await upsertActiveSoloRun(userId, nonce, startedAt, expiresAt);
}

async function isActiveSoloRunNonce(userId: number, nonce: string): Promise<boolean> {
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

// Per-account progressive cooldown for password checks (login & profile password change).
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

function getAccountLockRemainingMs(key: string, now = Date.now()): number {
  const entry = accountFailureMap.get(key);
  if (!entry) return 0;
  if (now - entry.lastFailedAt >= ACCOUNT_BACKOFF_WINDOW_MS && now >= entry.blockedUntil) {
    accountFailureMap.delete(key);
    return 0;
  }
  return entry.blockedUntil > now ? entry.blockedUntil - now : 0;
}

function recordAccountFailure(key: string, now = Date.now()): void {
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
  const prev = accountFailureMap.get(key);
  const count =
    prev && now - prev.lastFailedAt < ACCOUNT_BACKOFF_WINDOW_MS ? prev.count + 1 : 1;
  let blockedUntil = 0;
  if (count >= ACCOUNT_BACKOFF_FREE_ATTEMPTS) {
    const exponent = count - ACCOUNT_BACKOFF_FREE_ATTEMPTS;
    const delayMs = Math.min(ACCOUNT_BACKOFF_MAX_MS, 2_000 * Math.pow(2, exponent));
    blockedUntil = now + delayMs;
  }
  accountFailureMap.delete(key);
  accountFailureMap.set(key, { count, lastFailedAt: now, blockedUntil });
}

function clearAccountFailures(key: string): void {
  accountFailureMap.delete(key);
}

// Precomputed CRC32 table for PNG chunk integrity checks.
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

    if (marker === 0xd9) break; // EOI
    if (marker === 0xda) break; // SOS (entropy-coded image data follows)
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

function isValidAvatarWithStructure(raw: unknown): boolean {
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

function decodeAvatarToBytes(avatar: string): { contentType: string; body: Buffer } | null {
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

function buildFrameAncestorsDirective(): string[] {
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

function compressJsonMiddleware(req: Request, res: Response, next: NextFunction): void {
  // Never compress authentication responses (BREACH mitigation).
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

function handleScryptBusy(err: unknown, res: Response): boolean {
  if (err instanceof ScryptBusyError || (err as { status?: number })?.status === 503) {
    res.status(503).json({ error: 'Authentication service is busy. Please try again shortly.' });
    return true;
  }
  return false;
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', resolveTrustProxySetting());

  const allowedOrigins = buildAllowedOrigins();
  const wsAllowedOrigins = Array.from(allowedOrigins)
    .map((origin) => {
      if (origin.startsWith('https://')) return `wss://${origin.slice('https://'.length)}`;
      if (origin.startsWith('http://')) return `ws://${origin.slice('http://'.length)}`;
      return '';
    })
    .filter(Boolean);
  const frameAncestors = buildFrameAncestorsDirective();
  const denyFraming = frameAncestors.length === 1 && frameAncestors[0] === "'none'";

  app.use(
    helmet({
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
    })
  );

  const corsOptionsDelegate: CorsOptionsDelegate<Request> = (req, callback) => {
    const origin = req.headers.origin;
    if (!origin) {
      // Omit Access-Control-Allow-Origin when Origin header is absent.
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
  app.use(cors(corsOptionsDelegate));

  const apiLimiter = rateLimit({
    windowMs: 60_000,
    limit: 180,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.path === '/health' || req.path.startsWith('/avatars/'),
    message: { error: 'Too many requests. Please slow down and try again shortly.' },
  });

  const avatarLimiter = rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many avatar requests. Please slow down.' },
  });

  const leaderboardLimiter = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many leaderboard requests. Please slow down.' },
  });

  const roomLookupLimiter = rateLimit({
    windowMs: 60_000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many room lookups. Please slow down.' },
  });

  const authLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 15,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many sign-in attempts. Please wait a few minutes.' },
  });

  const profileLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many profile updates. Please wait a few minutes.' },
  });

  const runActionLimiter = rateLimit({
    windowMs: 5 * 60_000,
    limit: 40,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many run submissions. Please wait a moment.' },
  });

  let dbReady = false;
  let dbInitInFlight: Promise<void> | null = null;
  let dbRetryDelayMs = DB_RETRY_BASE_MS;
  let dbNextRetryAt = 0;

  const ensureDbInit = async (): Promise<boolean> => {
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

  void ensureDbInit();

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'ok' });
  });

  app.use('/api', apiLimiter);
  app.use('/api', compressJsonMiddleware);

  // Wait for DB init before stateful routes.
  app.use('/api', async (_req, res, next) => {
    const ready = await ensureDbInit();
    if (!ready) {
      res.status(503).json({ error: 'Database unavailable. Please try again shortly.' });
      return;
    }
    next();
  });

  // CSRF check for cookie-authenticated mutations.
  app.use('/api', (req, res, next) => {
    const isMutation =
      req.method === 'POST' ||
      req.method === 'PUT' ||
      req.method === 'PATCH' ||
      req.method === 'DELETE';
    if (isMutation && extractSessionCookie(req) && !verifyCookieCsrf(req, allowedOrigins)) {
      res.status(403).json({ error: 'Cross-origin request rejected.' });
      return;
    }
    next();
  });

  app.use(express.json({ limit: '256kb' }));

  // Avatars (cross-origin CORP scoped strictly here)
  app.get('/api/avatars/:userId', avatarLimiter, async (req, res) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    try {
      const userId = Number(req.params.userId);
      if (!Number.isInteger(userId) || userId <= 0) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(400).end();
        return;
      }
      const record = await getUserAvatarRecord(userId);
      if (!record.avatar) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(404).end();
        return;
      }

      res.setHeader('ETag', record.etag);
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      if (req.headers['if-none-match'] === record.etag) {
        res.status(304).end();
        return;
      }

      const decoded = decodeAvatarToBytes(record.avatar);
      if (!decoded) {
        res.removeHeader('ETag');
        res.setHeader('Cache-Control', 'no-store');
        res.status(404).end();
        return;
      }
      res.setHeader('Content-Type', decoded.contentType);
      res.setHeader('Content-Length', String(decoded.body.length));
      res.end(decoded.body);
    } catch (err) {
      console.error('Avatar fetch error:', err);
      res.setHeader('Cache-Control', 'no-store');
      res.status(500).end();
    }
  });

  // Auth
  app.post('/api/auth/register', authLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const uCheck = validateUsername(req.body?.username);
      if (!uCheck.ok) {
        res.status(400).json({ error: uCheck.error });
        return;
      }
      const pCheck = validatePassword(req.body?.password, 'set');
      if (!pCheck.ok) {
        res.status(400).json({ error: pCheck.error });
        return;
      }

      const rawAvatar = req.body?.avatar;
      if (!isValidAvatarWithStructure(rawAvatar)) {
        res.status(400).json({ error: 'Invalid profile picture format or dimensions.' });
        return;
      }
      const avatar = typeof rawAvatar === 'string' && rawAvatar.length > 0 ? rawAvatar : null;

      const usernameLower = uCheck.username.toLowerCase();
      const existing = await findUserByUsernameLower(usernameLower);
      if (existing) {
        res.status(409).json({ error: 'That username is already taken.' });
        return;
      }

      const initialGarage = req.body?.garage ? sanitizeGarageState(req.body.garage) : undefined;
      const passwordHash = await hashPassword(pCheck.password);
      const created = await createUser(
        uCheck.username,
        usernameLower,
        passwordHash,
        avatar,
        initialGarage
      );
      const sessionId = await createPersistentSession(created.id);
      setSessionCookie(req, res, sessionId);
      const token = signAuthToken({
        id: created.id,
        username: created.username,
        tokenVersion: created.token_version,
      });
      const userPayload = await getFullUserPayload(created);

      res.status(201).json({
        token,
        user: userPayload,
      });
    } catch (err) {
      if (handleScryptBusy(err, res)) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint|SQLITE_CONSTRAINT/i.test(msg)) {
        res.status(409).json({ error: 'That username is already taken.' });
        return;
      }
      console.error('Register error:', err);
      res.status(500).json({ error: 'Unable to create account right now.' });
    }
  });

  app.post('/api/auth/login', authLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const uCheck = validateUsername(req.body?.username);
      if (!uCheck.ok) {
        res.status(400).json({ error: 'Enter a valid username and password.' });
        return;
      }
      const pCheck = validatePassword(req.body?.password, 'login');
      if (!pCheck.ok) {
        res.status(400).json({ error: 'Enter a valid username and password.' });
        return;
      }

      const usernameLower = uCheck.username.toLowerCase();
      const lockoutKey = `login:${usernameLower}`;
      const waitMs = getAccountLockRemainingMs(lockoutKey);
      if (waitMs > 0) {
        res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
        res.status(429).json({ error: 'Too many failed attempts for this account. Please wait.' });
        return;
      }

      const user = await findUserByUsernameLower(usernameLower);
      if (!user) {
        // Constant-ish timing when user does not exist.
        await verifyDummyPassword(pCheck.password);
        recordAccountFailure(lockoutKey);
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      const valid = await verifyPassword(pCheck.password, user.password_hash);
      if (!valid) {
        recordAccountFailure(lockoutKey);
        res.status(401).json({ error: 'Invalid username or password.' });
        return;
      }

      clearAccountFailures(lockoutKey);
      const sessionId = await createPersistentSession(user.id);
      setSessionCookie(req, res, sessionId);
      const token = signAuthToken({
        id: user.id,
        username: user.username,
        tokenVersion: user.token_version,
      });
      const userPayload = await getFullUserPayload(user);
      res.json({
        token,
        user: userPayload,
      });
    } catch (err) {
      if (handleScryptBusy(err, res)) return;
      console.error('Login error:', err);
      res.status(500).json({ error: 'Unable to sign in right now.' });
    }
  });

  app.post('/api/auth/logout', optionalAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const cookieSession = extractSessionCookie(req);
      const bearer = extractBearerToken(req);
      const tasks: Promise<unknown>[] = [];
      const disconnectedHashes = new Set<string>();

      const disconnectHashOnce = (idHash: string) => {
        if (!idHash || disconnectedHashes.has(idHash)) return;
        disconnectedHashes.add(idHash);
        disconnectSessionSockets(idHash);
      };

      // Always revoke the cookie session whenever present.
      if (cookieSession) {
        const cookieHash = hashSessionId(cookieSession);
        tasks.push(revokeSessionId(cookieSession));
        disconnectHashOnce(cookieHash);
      }

      if (req.sessionIdHash) {
        tasks.push(deleteSessionByHash(req.sessionIdHash));
        disconnectHashOnce(req.sessionIdHash);
      } else if (bearer) {
        tasks.push(revokeSessionId(bearer));
        disconnectHashOnce(hashSessionId(bearer));
      }

      // Single-device logout: revoke only the current session and its sockets.
      // Only rotate token_version (global revocation) if authenticated purely by a stateless HMAC bearer token.
      const usedStatelessBearerOnly =
        Boolean(req.user?.id) && req.authSource === 'bearer' && !req.sessionIdHash && !cookieSession;
      if (usedStatelessBearerOnly && req.user?.id) {
        tasks.push(
          incrementTokenVersion(req.user.id).then(() => {
            invalidateTokenVersionCache(req.user!.id);
          })
        );
        activeSoloRuns.delete(req.user.id);
        tasks.push(clearActiveSoloRun(req.user.id));
        disconnectUserSockets(req.user.id);
      }

      await Promise.allSettled(tasks);
    } catch (err) {
      console.error('Logout session cleanup error:', err);
    } finally {
      clearSessionCookie(req, res);
    }
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        clearSessionCookie(req, res);
        res.status(401).json({ error: 'Account not found.' });
        return;
      }
      const token = signAuthToken({
        id: dbUser.id,
        username: dbUser.username,
        tokenVersion: dbUser.token_version,
      });
      const userPayload = await getFullUserPayload(dbUser);
      res.json({
        token,
        user: userPayload,
      });
    } catch (err) {
      console.error('Auth/me error:', err);
      res.status(500).json({ error: 'Unable to verify session right now.' });
    }
  });

  app.post('/api/auth/profile', profileLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        res.status(401).json({ error: 'Account not found.' });
        return;
      }

      const uCheck = validateUsername(req.body?.username);
      if (!uCheck.ok) {
        res.status(400).json({ error: uCheck.error });
        return;
      }

      const rawAvatar = req.body?.avatar;
      if (!isValidAvatarWithStructure(rawAvatar)) {
        res.status(400).json({ error: 'Invalid profile picture format or dimensions.' });
        return;
      }
      const avatar = typeof rawAvatar === 'string' && rawAvatar.length > 0 ? rawAvatar : null;

      const usernameLower = uCheck.username.toLowerCase();
      if (usernameLower !== dbUser.username_lower) {
        const existing = await findUserByUsernameLower(usernameLower);
        if (existing && existing.id !== dbUser.id) {
          res.status(409).json({ error: 'That username is already taken.' });
          return;
        }
      }

      let nextPasswordHash: string | undefined;
      const newPasswordRaw = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
      if (newPasswordRaw.length > 0) {
        const pwCheckKey = `pwchange:${dbUser.id}`;
        const waitMs = getAccountLockRemainingMs(pwCheckKey);
        if (waitMs > 0) {
          res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
          res.status(429).json({ error: 'Too many failed password checks. Please wait.' });
          return;
        }
        const currentPassword =
          typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
        if (!currentPassword || !(await verifyPassword(currentPassword, dbUser.password_hash))) {
          recordAccountFailure(pwCheckKey);
          res.status(401).json({ error: 'Current password is incorrect.' });
          return;
        }
        clearAccountFailures(pwCheckKey);

        const pCheck = validatePassword(newPasswordRaw, 'set');
        if (!pCheck.ok) {
          res.status(400).json({ error: pCheck.error });
          return;
        }
        nextPasswordHash = await hashPassword(pCheck.password);
      }

      const updated = await updateUserProfile({
        userId: dbUser.id,
        username: uCheck.username,
        usernameLower,
        previousUsername: dbUser.username,
        avatar,
        passwordHash: nextPasswordHash,
      });

      if (!updated) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }

      if (nextPasswordHash) {
        invalidateTokenVersionCache(updated.id);
        activeSoloRuns.delete(updated.id);
        await clearActiveSoloRun(updated.id);
        disconnectUserSockets(updated.id);
        const nextSessionId = await createPersistentSession(updated.id);
        setSessionCookie(req, res, nextSessionId);
      } else {
        const avatarRecord = await getUserAvatarRecord(updated.id);
        updateConnectedUserProfile(updated.id, {
          username: updated.username,
          avatar: formatPublicAvatar(updated.id, avatarRecord.avatar, avatarRecord.etag),
          isFounder: Boolean(updated.is_founder),
        });
      }

      const token = signAuthToken({
        id: updated.id,
        username: updated.username,
        tokenVersion: updated.token_version,
      });
      const userPayload = await getFullUserPayload(updated);
      res.json({
        token,
        user: userPayload,
      });
    } catch (err) {
      if (handleScryptBusy(err, res)) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint|SQLITE_CONSTRAINT/i.test(msg)) {
        res.status(409).json({ error: 'That username is already taken.' });
        return;
      }
      console.error('Profile update error:', err);
      res.status(500).json({ error: 'Unable to update profile right now.' });
    }
  });

  // Garage & career
  app.get('/api/career', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        res.status(401).json({ error: 'Account not found.' });
        return;
      }
      const userPayload = await getFullUserPayload(dbUser);
      res.json({
        credits: userPayload.credits,
        careerXp: userPayload.careerXp,
        stats: userPayload.stats,
        garage: userPayload.garage,
        missions: userPayload.missions,
        modeBestScores: userPayload.modeBestScores,
        isGrandmaster: userPayload.isGrandmaster,
        isFounder: userPayload.isFounder,
      });
    } catch (err) {
      console.error('Career fetch error:', err);
      res.status(500).json({ error: 'Unable to load driver career right now.' });
    }
  });

  app.post('/api/garage', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const selectedCar =
        typeof req.body?.selectedCar === 'string' && VALID_CAR_IDS.has(req.body.selectedCar)
          ? req.body.selectedCar
          : 'apex';
      const customizations =
        req.body?.customizations &&
        typeof req.body.customizations === 'object' &&
        !Array.isArray(req.body.customizations)
          ? (req.body.customizations as Record<string, CarCustomization>)
          : {};

      const updatedGarage = await saveUserGarageCosmetics(
        req.user.id,
        selectedCar,
        customizations
      );
      if (!updatedGarage) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }
      res.json({ garage: updatedGarage });
    } catch (err) {
      console.error('Garage sync error:', err);
      res.status(500).json({ error: 'Unable to sync garage right now.' });
    }
  });

  app.post('/api/garage/upgrade', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      const upgradeKey =
        typeof req.body?.upgradeKey === 'string'
          ? (req.body.upgradeKey as UpgradeKey)
          : ('' as UpgradeKey);
      const outcome = await purchaseUserUpgrade(req.user.id, carSpec, upgradeKey);
      if (outcome.ok === false) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }
      res.json({ credits: outcome.credits, garage: outcome.garage });
    } catch (err) {
      console.error('Upgrade purchase error:', err);
      res.status(500).json({ error: 'Unable to purchase upgrade right now.' });
    }
  });

  app.post('/api/garage/unlock', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      const outcome = await unlockUserCar(req.user.id, carSpec);
      if (outcome.ok === false) {
        res.status(outcome.status).json({ error: outcome.error });
        return;
      }
      res.json({
        credits: outcome.credits,
        garage: outcome.garage,
        modeBestScores: outcome.modeBestScores,
        isGrandmaster: outcome.isGrandmaster,
      });
    } catch (err) {
      console.error('Vehicle unlock error:', err);
      res.status(500).json({ error: 'Unable to unlock vehicle right now.' });
    }
  });

  app.post('/api/settings', requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const settings = await saveUserSettings(req.user.id, {
        soloMode:
          typeof req.body?.soloMode === 'string' ? (req.body.soloMode as SoloGameMode) : undefined,
        isMuted: req.body?.isMuted,
        autoAccelerate: req.body?.autoAccelerate,
        tiltEnabled: req.body?.tiltEnabled,
        hapticsEnabled: req.body?.hapticsEnabled,
        ghostEnabled: req.body?.ghostEnabled,
      });
      res.json({ settings });
    } catch (err) {
      console.error('Settings sync error:', err);
      res.status(500).json({ error: 'Unable to save settings right now.' });
    }
  });

  // Runs (MP tokens are issued in server/rooms.ts)
  app.post('/api/runs/start', runActionLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        res.status(401).json({ error: 'Account not found.' });
        return;
      }

      const rawCarSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      if (!VALID_CAR_IDS.has(rawCarSpec)) {
        res.status(400).json({ error: 'Invalid vehicle specification.' });
        return;
      }

      const garage = extractCloudGarage(dbUser);
      if (!garage.unlockedCars.includes(rawCarSpec)) {
        res.status(403).json({ error: 'Unlock this vehicle before starting a ranked run.' });
        return;
      }

      const rawGameMode = typeof req.body?.gameMode === 'string' ? req.body.gameMode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawGameMode as SoloGameMode)
        ? (rawGameMode as SoloGameMode)
        : 'classic';

      const issued = signRunToken({
        userId: dbUser.id,
        carSpec: rawCarSpec,
        gameMode,
        isMultiplayer: false,
      });
      await trackActiveSoloRun(dbUser.id, issued.nonce, issued.startedAt, issued.expiresAt);

      res.status(201).json({
        runToken: issued.runToken,
        startedAt: issued.startedAt,
        expiresAt: issued.expiresAt,
      });
    } catch (err) {
      console.error('Run start error:', err);
      res.status(500).json({ error: 'Unable to start run session right now.' });
    }
  });

  app.post('/api/runs/settle', runActionLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        res.status(401).json({ error: 'Account not found.' });
        return;
      }

      const score = Number(req.body?.score);
      const distanceKm = Number(req.body?.distanceKm);
      const nearMisses = Number(req.body?.nearMisses);
      const takedowns = Number(req.body?.takedowns);
      const bossesDefeated = Number(req.body?.bossesDefeated ?? 0);
      const isMultiplayer = Boolean(req.body?.isMultiplayer);

      if (
        !Number.isFinite(score) ||
        score < 0 ||
        score > 50_000_000 ||
        !Number.isFinite(distanceKm) ||
        distanceKm < 0 ||
        distanceKm > 5000 ||
        !Number.isFinite(nearMisses) ||
        nearMisses < 0 ||
        nearMisses > 100_000 ||
        !Number.isFinite(takedowns) ||
        takedowns < 0 ||
        takedowns > 100_000 ||
        !Number.isFinite(bossesDefeated) ||
        bossesDefeated < 0 ||
        bossesDefeated > 2000
      ) {
        res.status(400).json({ error: 'Invalid run telemetry.' });
        return;
      }

      const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      if (!VALID_CAR_IDS.has(carSpec)) {
        res.status(400).json({ error: 'Invalid vehicle specification.' });
        return;
      }
      const rawGameMode = typeof req.body?.gameMode === 'string' ? req.body.gameMode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawGameMode as SoloGameMode)
        ? (rawGameMode as SoloGameMode)
        : 'classic';
      const rawSector = Number(req.body?.sector ?? 1);
      const rawPeakSpeed = Number(req.body?.peakSpeedKmh ?? 0);
      const cleanScore = Math.floor(score);
      const cleanDistanceKm = Number(distanceKm.toFixed(2));
      const cleanSector = Number.isFinite(rawSector)
        ? Math.max(1, Math.min(1000, Math.floor(rawSector)))
        : 1;
      const cleanPeakSpeedKmh = Number.isFinite(rawPeakSpeed)
        ? Math.max(0, Math.min(2000, Math.floor(rawPeakSpeed)))
        : 0;
      const cleanNearMisses = Math.floor(nearMisses);
      const cleanTakedowns = Math.floor(takedowns);
      const cleanBossesDefeated = Math.floor(bossesDefeated);

      const tokenCheck = verifyRunToken(req.body?.runToken, dbUser.id);
      if (tokenCheck.ok === false) {
        res.status(403).json({ error: tokenCheck.error });
        return;
      }
      if (
        tokenCheck.payload.car !== carSpec ||
        tokenCheck.payload.mode !== gameMode ||
        tokenCheck.payload.mp !== isMultiplayer
      ) {
        res.status(403).json({ error: 'Run telemetry does not match the started run.' });
        return;
      }

      if (!tokenCheck.payload.mp && !(await isActiveSoloRunNonce(dbUser.id, tokenCheck.payload.nonce))) {
        res.status(409).json({ error: 'Run token has been replaced by a newer run or expired.' });
        return;
      }

      if (tokenCheck.payload.mp) {
        const mpCheck = verifyMultiplayerRun({
          userId: dbUser.id,
          roomCode: tokenCheck.payload.room,
          matchId: tokenCheck.payload.matchId,
          carSpec,
          gameMode,
          startedAt: tokenCheck.payload.iat,
          score: cleanScore,
          distanceKm: cleanDistanceKm,
          sector: cleanSector,
          peakSpeedKmh: cleanPeakSpeedKmh,
          nearMisses: cleanNearMisses,
          takedowns: cleanTakedowns,
        });
        if (mpCheck.ok === false) {
          res.status(403).json({ error: mpCheck.error });
          return;
        }
      }

      const garage = extractCloudGarage(dbUser);
      if (!garage.unlockedCars.includes(carSpec)) {
        res.status(403).json({ error: 'Vehicle is not unlocked on this account.' });
        return;
      }
      const authoritativeUpgrades = sanitizeUpgrades(garage.upgrades[carSpec] ?? DEFAULT_CAR_UPGRADES);

      const metricsCheck = validateRunMetrics({
        carSpec,
        upgrades: authoritativeUpgrades,
        gameMode,
        isMultiplayer: tokenCheck.payload.mp,
        elapsedMs: tokenCheck.elapsedMs,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        bossesDefeated: cleanBossesDefeated,
      });
      if (metricsCheck.ok === false) {
        res.status(400).json({ error: metricsCheck.error });
        return;
      }

      const payloadHash = hashRunMetrics({
        carSpec,
        gameMode,
        isMultiplayer: tokenCheck.payload.mp,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        bossesDefeated: cleanBossesDefeated,
      });

      const nonceCheck = await consumeRunNonce(
        tokenCheck.payload.nonce,
        'settle',
        dbUser.id,
        tokenCheck.payload.iat + getMaxRunDurationMs(tokenCheck.payload.mode),
        payloadHash
      );
      if (nonceCheck.ok === false) {
        res.status(409).json({
          error:
            nonceCheck.reason === 'payload_mismatch'
              ? 'Run telemetry does not match the score submitted for this run.'
              : 'This run has already been settled.',
        });
        return;
      }

      // Derive run_key from the verified nonce. Do not release nonce on ambiguous DB errors.
      const serverRunKey = `run_${dbUser.id}_${tokenCheck.payload.nonce}`;
      const settled = await settleUserRun({
        userId: dbUser.id,
        runKey: serverRunKey,
        carSpec,
        gameMode,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        bossesDefeated: cleanBossesDefeated,
        isMultiplayer: tokenCheck.payload.mp,
      });

      if (!settled) {
        res.status(404).json({ error: 'Account not found.' });
        return;
      }
      res.json(settled);
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 409) {
        res.status(409).json({ error: 'Run settlement conflicted with another update. Please retry.' });
        return;
      }
      console.error('Run settlement error:', err);
      res.status(500).json({ error: 'Unable to settle run rewards right now.' });
    }
  });

  // Leaderboard & ghosts
  app.get('/api/leaderboard', leaderboardLimiter, optionalAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const rawCar = typeof req.query.car === 'string' ? req.query.car : 'all';
      const carFilter =
        rawCar === 'all' || VALID_CAR_IDS.has(rawCar) || VALID_CLASS_FILTERS.has(rawCar)
          ? rawCar
          : 'all';
      const rawMode = typeof req.query.mode === 'string' ? req.query.mode : 'all';
      const modeFilter = VALID_MODE_FILTERS.has(rawMode) ? rawMode : 'all';

      const data = await getLeaderboardData(carFilter, modeFilter, req.user?.id ?? null, 25);
      res.json(data);
    } catch (err) {
      console.error('Leaderboard fetch error:', err);
      res.status(500).json({ error: 'Unable to load leaderboard right now.' });
    }
  });

  app.get('/api/ghost', leaderboardLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const rawMode = typeof req.query.mode === 'string' ? req.query.mode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawMode as SoloGameMode)
        ? (rawMode as SoloGameMode)
        : 'classic';
      const rawCar = typeof req.query.car === 'string' ? req.query.car : undefined;
      const ghost = await getTopGhostReplay(gameMode, rawCar);
      res.json({ ghost });
    } catch (err) {
      console.error('Ghost fetch error:', err);
      res.status(500).json({ error: 'Unable to load ghost replay.' });
    }
  });

  app.post('/api/leaderboard', runActionLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const dbUser = req.dbUser ?? (await findUserById(req.user.id));
      if (!dbUser) {
        res.status(401).json({ error: 'Account not found.' });
        return;
      }

      const carSpec = typeof req.body?.carSpec === 'string' ? req.body.carSpec : '';
      if (!VALID_CAR_IDS.has(carSpec)) {
        res.status(400).json({ error: 'Invalid car specification.' });
        return;
      }

      const score = Number(req.body?.score);
      const distanceKm = Number(req.body?.distanceKm);
      const sector = Number(req.body?.sector);
      const peakSpeedKmh = Number(req.body?.peakSpeedKmh);
      const nearMisses = Number(req.body?.nearMisses);
      const takedowns = Number(req.body?.takedowns);
      const bossesDefeated = Number(req.body?.bossesDefeated ?? 0);
      const mode = req.body?.mode === 'multiplayer' ? 'multiplayer' : 'solo';
      const rawGameMode = typeof req.body?.gameMode === 'string' ? req.body.gameMode : 'classic';
      const gameMode: SoloGameMode = VALID_GAME_MODES.has(rawGameMode as SoloGameMode)
        ? (rawGameMode as SoloGameMode)
        : 'classic';

      let invalidField: string | null = null;
      if (!Number.isFinite(score) || score < 0 || score > 50_000_000) invalidField = 'score';
      else if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > 5000)
        invalidField = 'distance';
      else if (!Number.isFinite(sector) || sector < 1 || sector > 1000) invalidField = 'sector';
      else if (!Number.isFinite(peakSpeedKmh) || peakSpeedKmh < 0 || peakSpeedKmh > 2000)
        invalidField = 'peak speed';
      else if (!Number.isFinite(nearMisses) || nearMisses < 0 || nearMisses > 100_000)
        invalidField = 'near misses';
      else if (!Number.isFinite(takedowns) || takedowns < 0 || takedowns > 100_000)
        invalidField = 'takedowns';
      else if (!Number.isFinite(bossesDefeated) || bossesDefeated < 0 || bossesDefeated > 2000)
        invalidField = 'bosses';

      if (invalidField) {
        res.status(400).json({ error: `Invalid score submission payload (${invalidField}).` });
        return;
      }

      const cleanScore = Math.floor(score);
      const cleanDistanceKm = Number(distanceKm.toFixed(2));
      const cleanSector = Math.floor(sector);
      const cleanPeakSpeedKmh = Math.floor(peakSpeedKmh);
      const cleanNearMisses = Math.floor(nearMisses);
      const cleanTakedowns = Math.floor(takedowns);
      const cleanBossesDefeated = Math.floor(bossesDefeated);

      const tokenCheck = verifyRunToken(req.body?.runToken, dbUser.id);
      if (tokenCheck.ok === false) {
        res.status(403).json({ error: tokenCheck.error });
        return;
      }
      const expectedMode = tokenCheck.payload.mp ? 'multiplayer' : 'solo';
      if (
        tokenCheck.payload.car !== carSpec ||
        tokenCheck.payload.mode !== gameMode ||
        mode !== expectedMode
      ) {
        res.status(403).json({ error: 'Score submission does not match the started run.' });
        return;
      }

      if (!tokenCheck.payload.mp && !(await isActiveSoloRunNonce(dbUser.id, tokenCheck.payload.nonce))) {
        res.status(409).json({ error: 'Run token has been replaced by a newer run or expired.' });
        return;
      }

      if (tokenCheck.payload.mp) {
        const mpCheck = verifyMultiplayerRun({
          userId: dbUser.id,
          roomCode: tokenCheck.payload.room,
          matchId: tokenCheck.payload.matchId,
          carSpec,
          gameMode,
          startedAt: tokenCheck.payload.iat,
          score: cleanScore,
          distanceKm: cleanDistanceKm,
          sector: cleanSector,
          peakSpeedKmh: cleanPeakSpeedKmh,
          nearMisses: cleanNearMisses,
          takedowns: cleanTakedowns,
        });
        if (mpCheck.ok === false) {
          res.status(403).json({ error: mpCheck.error });
          return;
        }
      }

      const garage = extractCloudGarage(dbUser);
      if (!garage.unlockedCars.includes(carSpec)) {
        res.status(403).json({ error: 'Vehicle is not unlocked on this account.' });
        return;
      }
      const authoritativeUpgrades = sanitizeUpgrades(garage.upgrades[carSpec] ?? DEFAULT_CAR_UPGRADES);

      const metricsCheck = validateRunMetrics({
        carSpec,
        upgrades: authoritativeUpgrades,
        gameMode,
        isMultiplayer: tokenCheck.payload.mp,
        elapsedMs: tokenCheck.elapsedMs,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        bossesDefeated: cleanBossesDefeated,
      });
      if (metricsCheck.ok === false) {
        res.status(400).json({ error: metricsCheck.error });
        return;
      }

      let ghostSamples: GhostSample[] | undefined;
      if (Array.isArray(req.body?.ghostSamples)) {
        const sanitized = sanitizeGhostSamples(req.body.ghostSamples);
        if (sanitized.length > 0) {
          ghostSamples = sanitized;
        }
      }

      // Require ghost replay samples for ranked solo leaderboard submissions.
      if (mode === 'solo') {
        if (!ghostSamples || ghostSamples.length < 4) {
          res.status(400).json({ error: 'Ghost replay telemetry is required for ranked solo runs.' });
          return;
        }
        const ghostCheck = validateGhostReplayConsistency({
          ghostSamples,
          carSpec,
          upgrades: authoritativeUpgrades,
          gameMode,
          elapsedMs: tokenCheck.elapsedMs,
          distanceKm: cleanDistanceKm,
          sector: cleanSector,
        });
        if (ghostCheck.ok === false) {
          res.status(400).json({ error: ghostCheck.error });
          return;
        }
      }

      const payloadHash = hashRunMetrics({
        carSpec,
        gameMode,
        isMultiplayer: tokenCheck.payload.mp,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        bossesDefeated: cleanBossesDefeated,
      });

      const nonceCheck = await consumeRunNonce(
        tokenCheck.payload.nonce,
        'leaderboard',
        dbUser.id,
        tokenCheck.payload.iat + getMaxRunDurationMs(tokenCheck.payload.mode),
        payloadHash
      );
      if (nonceCheck.ok === false) {
        res.status(409).json({
          error:
            nonceCheck.reason === 'payload_mismatch'
              ? 'Score submission does not match settled telemetry for this run.'
              : 'This run has already been submitted.',
        });
        return;
      }

      const { id, updated } = await insertScore({
        userId: dbUser.id,
        username: dbUser.username,
        carSpec,
        score: cleanScore,
        distanceKm: cleanDistanceKm,
        sector: cleanSector,
        peakSpeedKmh: cleanPeakSpeedKmh,
        nearMisses: cleanNearMisses,
        takedowns: cleanTakedowns,
        mode,
        gameMode,
        ghostCustomization: req.body?.ghostCustomization as CarCustomization | undefined,
        ghostSamples,
      });

      if (!updated) {
        res.status(201).json({
          id,
          updated: false,
          myRank: null,
        });
        return;
      }

      const includeRank = req.query.includeRank === '1';
      if (includeRank) {
        const rankMode = mode === 'multiplayer' ? 'multiplayer' : gameMode;
        const [board, summary] = await Promise.all([
          getLeaderboardData('all', rankMode, dbUser.id, 25),
          getUserGrandmasterSummary(dbUser),
        ]);
        res.status(201).json({
          id,
          updated,
          myRank: board.myEntry?.rank ?? null,
          modeBestScores: summary.modeBestScores,
          isGrandmaster: summary.isGrandmaster,
          garage: summary.garage,
        });
        return;
      }

      const summary = await getUserGrandmasterSummary(dbUser);
      res.status(201).json({
        id,
        updated,
        myRank: null,
        modeBestScores: summary.modeBestScores,
        isGrandmaster: summary.isGrandmaster,
        garage: summary.garage,
      });
    } catch (err) {
      console.error('Leaderboard submit error:', err);
      res.status(500).json({ error: 'Unable to save score right now.' });
    }
  });

  // Rooms (authenticated & rate-limited to avoid unauthenticated enumeration)
  app.get('/api/rooms/:code', roomLookupLimiter, requireAuth, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(code)) {
      res.json({ exists: false });
      return;
    }
    const info = roomExists(code);
    if (!info.exists) {
      res.json({ exists: false });
      return;
    }
    res.json({
      exists: true,
      joinable: info.status === 'LOBBY' && (info.playerCount ?? 0) < 4,
    });
  });

  const server = http.createServer(app);
  attachMultiplayerWebSocket(server);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const indexPath = path.join(distDir, 'index.html');
    app.use(express.static(distDir));
    app.use((req, res) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'Not found.' });
        return;
      }
      if (req.path === '/ws' || req.path.startsWith('/ws/')) {
        res.status(404).type('text/plain').send('Not Found');
        return;
      }
      if ((req.method !== 'GET' && req.method !== 'HEAD') || path.posix.extname(req.path)) {
        res.status(404).type('text/plain').send('Not Found');
        return;
      }
      res.status(200).sendFile(indexPath);
    });
  }

  // Global JSON error handler (prevents HTML stack traces on malformed JSON or oversized payloads).
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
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
  });

  server.on('error', (err) => {
    console.error('HTTP server error:', err);
    process.exit(1);
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Redline Runner server listening on http://0.0.0.0:${PORT}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);
    stopMaintenancePruning();
    closeMultiplayerWebSocket();
    server.close(() => {
      process.exit(exitCode);
    });
    setTimeout(() => process.exit(exitCode), 5000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('uncaughtException', (err) => {
    console.error('Fatal uncaught exception:', err);
    shutdown('uncaughtException', 1);
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
