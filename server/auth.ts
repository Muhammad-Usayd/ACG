import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import {
  type DbUser,
  createSessionRecord,
  deleteSessionByHash,
  findValidSessionWithUser,
  getUserTokenVersion,
  pruneExpiredSessions,
  touchSessionRecord,
} from './db.ts';
import {
  type CarUpgrades,
  type GhostSample,
  type SoloGameMode,
  MAX_UPGRADE_STAGE,
  VALID_GAME_MODES,
  computeUpgradedSpec,
  sanitizeUpgrades,
} from '../src/game/progression.ts';
import type { ApiErrorCode } from '../src/game/errorCodes.ts';
import { getCarSpec } from '../src/game/vehicles.ts';

function resolveSessionSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  if (configured && configured.length > 0) {
    if (process.env.NODE_ENV === 'production') {
      const uniqueChars = new Set(configured).size;
      if (configured.length < 32 || uniqueChars < 8) {
        throw new Error(
          'CRITICAL: SESSION_SECRET must be at least 32 high-entropy characters in production.'
        );
      }
    }
    return configured;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'CRITICAL: SESSION_SECRET environment variable must be set in production.'
    );
  }
  return crypto.randomBytes(32).toString('hex');
}

const SESSION_SECRET = resolveSessionSecret();

const RUN_TOKEN_SECRET = crypto
  .createHmac('sha256', SESSION_SECRET)
  .update('redline-run-token-v1')
  .digest();

export const SESSION_COOKIE_NAME = 'redline_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_RENEW_THRESHOLD_MS = 24 * 60 * 60 * 1000;
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24h; renewed from HttpOnly DB session on /api/auth/me

const DEFAULT_ALLOWED_ORIGINS = [
  'https://usaydzwebgame.abasthan.app',
  'https://usaydzwebgame.netlify.app',
];
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

const TOKEN_VERSION_CACHE_TTL_MS = 5_000;
const TOKEN_VERSION_CACHE_MAX_ENTRIES = 500;

export const MIN_RUN_DURATION_MS = 1_500;
export const MAX_RUN_DURATION_MS = 2 * 60 * 60 * 1000; // 2h cap for endless mode
const MODE_MAX_RUN_DURATION_MS: Record<SoloGameMode, number> = {
  classic: 30 * 60 * 1000,
  blitz: 20 * 60 * 1000,
  hardcore: 25 * 60 * 1000,
  endless: MAX_RUN_DURATION_MS,
};

const SECTOR_LENGTH_KM = 1.15;
const ARCADE_DISTANCE_SCALE = 2.1;

export const MAX_GHOST_SAMPLES = 720;
const GHOST_TIME_BUFFER_SEC = 3;
const GHOST_FINAL_DISTANCE_TOLERANCE_KM = 0.15;
const GHOST_STEP_ROUNDING_TOLERANCE_KM = 0.006;

const SCRYPT_KEY_LEN = 64;
const SCRYPT_OPTIONS: crypto.ScryptOptions = {
  N: 16384,
  r: 8,
  p: 1,
};
const MAX_CONCURRENT_SCRYPT = Math.max(
  1,
  Math.min(8, Number(process.env.SCRYPT_MAX_CONCURRENCY) || 2)
);
const MAX_SCRYPT_QUEUE = Math.max(
  4,
  Math.min(32, Number(process.env.SCRYPT_MAX_QUEUE) || 14)
);

let activeScryptCount = 0;
const scryptWaitQueue: Array<() => void> = [];

export class ScryptBusyError extends Error {
  status = 503;
  constructor() {
    super('Authentication service is busy. Please try again shortly.');
    this.name = 'ScryptBusyError';
  }
}

function acquireScryptSlot(): Promise<void> {
  if (activeScryptCount < MAX_CONCURRENT_SCRYPT) {
    activeScryptCount += 1;
    return Promise.resolve();
  }
  if (scryptWaitQueue.length >= MAX_SCRYPT_QUEUE) {
    return Promise.reject(new ScryptBusyError());
  }
  return new Promise((resolve) => {
    scryptWaitQueue.push(() => {
      activeScryptCount += 1;
      resolve();
    });
  });
}

function releaseScryptSlot(): void {
  activeScryptCount = Math.max(0, activeScryptCount - 1);
  const next = scryptWaitQueue.shift();
  if (next) {
    next();
  }
}

const COMMON_WEAK_PASSWORDS = new Set([
  '12345678',
  '123456789',
  '1234567890',
  '01234567',
  '0123456789',
  'password',
  'password1',
  'password123',
  'qwerty12',
  'qwerty123',
  'letmein1',
  'admin123',
  'redline1',
  'aaaaaaaa',
]);

let cachedDummyHash: string | null = null;
function getDummyPasswordHash(): string {
  if (!cachedDummyHash) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync('redline-timing-dummy-value', salt, SCRYPT_KEY_LEN, SCRYPT_OPTIONS);
    cachedDummyHash = `${salt}:${derived.toString('hex')}`;
  }
  return cachedDummyHash;
}

const tokenVersionCache = new Map<number, { version: number; expiresAt: number }>();

export interface AuthUser {
  id: number;
  username: string;
  tokenVersion?: number;
  isFounder?: boolean;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
  dbUser?: DbUser;
  sessionIdHash?: string;
  authSource?: 'cookie' | 'bearer';
}

export type UpgradeTuple = [number, number, number, number];

export interface RunTokenPayload {
  uid: number;
  car: string;
  mode: SoloGameMode;
  mp: boolean;
  up?: UpgradeTuple;
  room?: string;
  matchId?: string;
  iat: number;
  nonce: string;
}

export function upgradesToTuple(upgrades?: Partial<CarUpgrades> | null): UpgradeTuple {
  const clean = sanitizeUpgrades(upgrades);
  return [clean.engine, clean.nitro, clean.tires, clean.armor];
}

export function upgradesMatchTuple(
  upgrades: CarUpgrades,
  tuple?: UpgradeTuple | unknown
): boolean {
  if (tuple === undefined || tuple === null) return true;
  if (!Array.isArray(tuple) || tuple.length !== 4) return false;
  const clamp = (v: unknown) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_UPGRADE_STAGE;
  if (!tuple.every(clamp)) return false;
  return (
    upgrades.engine === tuple[0] &&
    upgrades.nitro === tuple[1] &&
    upgrades.tires === tuple[2] &&
    upgrades.armor === tuple[3]
  );
}

/**
 * Fixed per-mode maximum run duration derived solely from the server-signed token mode.
 * Never trusts client-supplied sector counts.
 */
export function getMaxRunDurationMs(gameMode: SoloGameMode): number {
  return MODE_MAX_RUN_DURATION_MS[gameMode] ?? MODE_MAX_RUN_DURATION_MS.classic;
}

export function resolveTrustProxySetting(): boolean | number | string {
  const raw = process.env.TRUST_PROXY?.trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'false') {
    return false;
  }
  if (raw.toLowerCase() === 'true') {
    return 1;
  }
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    return hops > 0 ? Math.min(hops, 10) : false;
  }
  return raw;
}

export function getClientIpFromRequest(req: {
  headers: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
}): string {
  const remote = req.socket?.remoteAddress || 'unknown';
  const trustProxy = resolveTrustProxySetting();
  if (trustProxy === false) {
    return remote;
  }

  const rawXff = req.headers['x-forwarded-for'];
  const xffStr = Array.isArray(rawXff) ? rawXff.join(',') : rawXff;
  if (typeof xffStr !== 'string' || xffStr.trim().length === 0) {
    return remote;
  }

  const parts = xffStr
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return remote;
  }

  if (typeof trustProxy === 'number') {
    const idx = Math.max(0, parts.length - trustProxy);
    return parts[idx];
  }

  // Named/subnet trust proxy mode: trust right-most forwarded hop only when direct peer is loopback/private
  const normalizedRemote = remote.replace(/^::ffff:/, '');
  const isLocalProxy =
    normalizedRemote === '127.0.0.1' ||
    normalizedRemote === '::1' ||
    normalizedRemote.startsWith('10.') ||
    normalizedRemote.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(normalizedRemote);

  return isLocalProxy ? parts[parts.length - 1] : remote;
}

async function scryptAsync(password: string, salt: string, keyLen: number): Promise<Buffer> {
  await acquireScryptSlot();
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(password, salt, keyLen, SCRYPT_OPTIONS, (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey as Buffer);
      });
    });
  } finally {
    releaseScryptSlot();
  }
}

export function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function buildAllowedOrigins(): Set<string> {
  const raw = process.env.ALLOWED_ORIGINS?.trim();
  const isProd = process.env.NODE_ENV === 'production';
  const origins = new Set<string>();

  if (raw) {
    // Honor explicit ALLOWED_ORIGINS override without force-adding hardcoded defaults.
    for (const item of raw.split(',')) {
      const normalized = normalizeOrigin(item);
      if (normalized && (!isProd || normalized.startsWith('https://'))) {
        origins.add(normalized);
      }
    }
  } else {
    for (const item of DEFAULT_ALLOWED_ORIGINS) {
      const normalized = normalizeOrigin(item);
      if (normalized) {
        origins.add(normalized);
      }
    }
  }

  const appUrl = process.env.APP_URL?.trim();
  if (appUrl) {
    const normalizedAppUrl = normalizeOrigin(appUrl);
    if (normalizedAppUrl && (!isProd || normalizedAppUrl.startsWith('https://'))) {
      origins.add(normalizedAppUrl);
    }
  }
  return origins;
}

export function isOriginAllowed(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  allowedOrigins: Set<string>,
  isSecureReq?: boolean
): boolean {
  const isProd = process.env.NODE_ENV === 'production';
  if (typeof originHeader !== 'string' || originHeader.trim().length === 0) {
    return false;
  }

  const normalizedOrigin = normalizeOrigin(originHeader);
  if (!normalizedOrigin) {
    return false;
  }

  // Never trust plaintext http:// origins in production.
  if (isProd && !normalizedOrigin.startsWith('https://')) {
    return false;
  }

  if (allowedOrigins.has(normalizedOrigin)) {
    return true;
  }
  if (!isProd && LOCALHOST_ORIGIN_RE.test(normalizedOrigin)) {
    return true;
  }

  // Compare full origin (scheme + host + port), never bare Host alone.
  const rawHost = typeof hostHeader === 'string' ? hostHeader.trim() : '';
  if (rawHost && !rawHost.includes(',') && !/\s/.test(rawHost) && !rawHost.includes('/')) {
    const expectedProto = isProd ? 'https:' : isSecureReq ? 'https:' : 'http:';
    const expectedOrigin = normalizeOrigin(`${expectedProto}//${rawHost}`);
    if (expectedOrigin && normalizedOrigin.toLowerCase() === expectedOrigin.toLowerCase()) {
      return true;
    }
  }

  return false;
}

export function validateUsername(
  raw: unknown
): { ok: true; username: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Username is required.' };
  }
  const trimmed = raw.trim();
  if (trimmed.length < 3 || trimmed.length > 20) {
    return { ok: false, error: 'Username must be 3 to 20 characters.' };
  }
  if (!/^[a-zA-Z0-9_]+$/.test(trimmed)) {
    return { ok: false, error: 'Username may only contain letters, numbers, and underscores.' };
  }
  return { ok: true, username: trimmed };
}

/**
 * Use mode='set' on registration and password changes to enforce the stronger policy,
 * and mode='login' on sign-in so existing accounts with 6-character passwords keep working.
 */
export function validatePassword(
  raw: unknown,
  mode: 'set' | 'login' = 'set'
): { ok: true; password: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Password is required.' };
  }
  if (mode === 'login') {
    if (raw.length === 0 || raw.length > 72) {
      return { ok: false, error: 'Invalid username or password.' };
    }
    return { ok: true, password: raw };
  }
  if (raw.length < 8 || raw.length > 72) {
    return { ok: false, error: 'Password must be between 8 and 72 characters.' };
  }
  if (COMMON_WEAK_PASSWORDS.has(raw.toLowerCase()) || /^(.)\1+$/.test(raw)) {
    return { ok: false, error: 'Please choose a stronger, less predictable password.' };
  }
  return { ok: true, password: raw };
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, SCRYPT_KEY_LEN);
  return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, hexKey] = parts;
  if (!salt || !hexKey || !/^[0-9a-f]+$/i.test(hexKey)) return false;
  try {
    const derived = await scryptAsync(password, salt, SCRYPT_KEY_LEN);
    const storedBuf = Buffer.from(hexKey, 'hex');
    if (derived.length !== storedBuf.length) return false;
    return crypto.timingSafeEqual(derived, storedBuf);
  } catch (err) {
    if (err instanceof ScryptBusyError) {
      throw err;
    }
    return false;
  }
}

export async function verifyDummyPassword(password: string): Promise<void> {
  await verifyPassword(password, getDummyPasswordHash());
}

export function generateSessionId(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSessionId(rawId: string): string {
  return crypto.createHash('sha256').update(rawId).digest('hex');
}

function getCookieValues(cookieHeader: string | undefined, targetName: string): string[] {
  const values: string[] = [];
  if (!cookieHeader) return values;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key !== targetName) continue;
    const rawVal = part.slice(eqIdx + 1).trim();
    try {
      values.push(decodeURIComponent(rawVal));
    } catch {
      values.push(rawVal);
    }
  }
  return values;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (!key || Object.prototype.hasOwnProperty.call(out, key)) continue; // first-cookie-wins
    const rawVal = part.slice(eqIdx + 1).trim();
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function extractSessionCookie(req: {
  headers: { cookie?: string | string[] };
}): string | null {
  const rawHeader = Array.isArray(req.headers.cookie)
    ? req.headers.cookie.join('; ')
    : req.headers.cookie;
  const matches = getCookieValues(rawHeader, SESSION_COOKIE_NAME);
  // Reject duplicate session cookies to prevent cookie-shadowing attacks.
  if (matches.length !== 1) return null;
  const val = matches[0];
  return val && val.length >= 16 && val.length <= 256 ? val : null;
}

function shouldUseSecureCookie(req: Request): boolean {
  if (process.env.NODE_ENV === 'production') return true;
  if (req.secure) return true;
  return false;
}

function resolveSameSiteMode(): 'lax' | 'none' {
  const raw = process.env.COOKIE_SAMESITE?.trim().toLowerCase();
  if (raw === 'none') return 'none';
  return 'lax';
}

function buildCookieAttributes(req: Request, maxAgeSeconds: number): string {
  const secure = shouldUseSecureCookie(req);
  const sameSite = resolveSameSiteMode();
  if (secure && sameSite === 'none') {
    return `Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=None; Partitioned`;
  }
  if (secure) {
    return `Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
  }
  return `Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax`;
}

export function setSessionCookie(req: Request, res: Response, rawSessionId: string): void {
  const maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000);
  res.append(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawSessionId)}; ${buildCookieAttributes(req, maxAgeSeconds)}`
  );
}

export function clearSessionCookie(req: Request, res: Response): void {
  res.append('Set-Cookie', `${SESSION_COOKIE_NAME}=; ${buildCookieAttributes(req, 0)}`);
}

export async function createPersistentSession(userId: number): Promise<string> {
  const rawId = generateSessionId();
  const idHash = hashSessionId(rawId);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  await createSessionRecord({ idHash, userId, expiresAt, now });

  if (Math.random() < 0.05) {
    void pruneExpiredSessions(now).catch(() => {});
  }
  return rawId;
}

export async function verifySessionId(
  rawId: string | null | undefined
): Promise<{ user: AuthUser; dbUser: DbUser; idHash: string } | null> {
  if (!rawId || typeof rawId !== 'string' || rawId.length < 16 || rawId.length > 256) {
    return null;
  }
  const now = Date.now();
  const idHash = hashSessionId(rawId);
  const found = await findValidSessionWithUser(idHash, now);
  if (!found) return null;

  if (now - found.lastSeenAt >= SESSION_RENEW_THRESHOLD_MS) {
    const nextExpiry = now + SESSION_TTL_MS;
    void touchSessionRecord(idHash, now, nextExpiry).catch(() => {});
  }

  return {
    user: {
      id: found.user.id,
      username: found.user.username,
      tokenVersion: found.user.token_version,
      isFounder: Boolean(found.user.is_founder),
    },
    dbUser: found.user,
    idHash,
  };
}

export async function revokeSessionId(rawId: string | null | undefined): Promise<void> {
  if (!rawId || typeof rawId !== 'string' || rawId.length < 16) return;
  await deleteSessionByHash(hashSessionId(rawId));
}

export function verifyCookieCsrf(req: Request, allowedOrigins: Set<string>): boolean {
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
    return isOriginAllowed(originHeader, req.headers.host, allowedOrigins, req.secure);
  }
  // Require a custom header when Origin is omitted on cookie mutations.
  const xrw = req.headers['x-requested-with'];
  return typeof xrw === 'string' && xrw.trim().length > 0;
}

export function invalidateTokenVersionCache(userId: number): void {
  tokenVersionCache.delete(userId);
}

function setCachedTokenVersion(userId: number, version: number): void {
  const now = Date.now();
  if (tokenVersionCache.size >= TOKEN_VERSION_CACHE_MAX_ENTRIES && !tokenVersionCache.has(userId)) {
    const oldestKey = tokenVersionCache.keys().next().value;
    if (oldestKey !== undefined) {
      tokenVersionCache.delete(oldestKey);
    }
  }
  tokenVersionCache.delete(userId);
  tokenVersionCache.set(userId, {
    version,
    expiresAt: now + TOKEN_VERSION_CACHE_TTL_MS,
  });
}

export async function getCurrentTokenVersion(userId: number): Promise<number | null> {
  const now = Date.now();
  const cached = tokenVersionCache.get(userId);
  if (cached && cached.expiresAt > now) {
    return cached.version;
  }
  if (cached) {
    tokenVersionCache.delete(userId);
  }

  const dbVersion = await getUserTokenVersion(userId);
  if (dbVersion === null) {
    return null;
  }
  setCachedTokenVersion(userId, dbVersion);
  return dbVersion;
}

interface TokenPayload {
  uid: number;
  usr: string;
  tv: number;
  exp: number;
}

export function signAuthToken(user: {
  id: number;
  username: string;
  tokenVersion: number;
}): string {
  const payload: TokenPayload = {
    uid: user.id,
    usr: user.username,
    tv: user.tokenVersion,
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifyAuthToken(
  token: string | undefined | null
): { id: number; username: string; tokenVersion: number; exp: number } | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  try {
    const expectedSig = crypto
      .createHmac('sha256', SESSION_SECRET)
      .update(payloadB64)
      .digest('base64url');

    const sigBuf = Buffer.from(sigB64, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    const decoded = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as Partial<TokenPayload>;
    if (
      typeof decoded.uid !== 'number' ||
      !Number.isInteger(decoded.uid) ||
      decoded.uid <= 0 ||
      typeof decoded.usr !== 'string' ||
      typeof decoded.tv !== 'number' ||
      !Number.isInteger(decoded.tv) ||
      decoded.tv < 0 ||
      typeof decoded.exp !== 'number' ||
      decoded.exp < Date.now()
    ) {
      return null;
    }

    return {
      id: decoded.uid,
      username: decoded.usr,
      tokenVersion: decoded.tv,
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}

export async function verifyAuthTokenWithRevocation(
  token: string | undefined | null
): Promise<AuthUser | null> {
  const signed = verifyAuthToken(token);
  if (!signed) return null;

  const currentVersion = await getCurrentTokenVersion(signed.id);
  if (currentVersion === null || currentVersion !== signed.tokenVersion) {
    return null;
  }

  return {
    id: signed.id,
    username: signed.username,
    tokenVersion: signed.tokenVersion,
  };
}

export function signRunToken(params: {
  userId: number;
  carSpec: string;
  gameMode: SoloGameMode;
  upgrades?: CarUpgrades;
  isMultiplayer?: boolean;
  roomCode?: string;
  matchId?: string;
}): { runToken: string; startedAt: number; nonce: string; expiresAt: number } {
  const startedAt = Date.now();
  const nonce = crypto.randomBytes(16).toString('base64url');
  const isMp = Boolean(params.isMultiplayer);
  const cleanRoom =
    isMp && typeof params.roomCode === 'string' && /^[A-Z0-9]{4,10}$/i.test(params.roomCode.trim())
      ? params.roomCode.trim().toUpperCase()
      : undefined;
  const cleanMatchId =
    isMp && typeof params.matchId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(params.matchId.trim())
      ? params.matchId.trim()
      : undefined;
  const up = params.upgrades ? upgradesToTuple(params.upgrades) : undefined;

  const payload: RunTokenPayload = {
    uid: params.userId,
    car: params.carSpec,
    mode: params.gameMode,
    mp: isMp,
    ...(up ? { up } : {}),
    ...(cleanRoom ? { room: cleanRoom } : {}),
    ...(cleanMatchId ? { matchId: cleanMatchId } : {}),
    iat: startedAt,
    nonce,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', RUN_TOKEN_SECRET)
    .update(payloadB64)
    .digest('base64url');
  return {
    runToken: `${payloadB64}.${sig}`,
    startedAt,
    nonce,
    expiresAt: startedAt + getMaxRunDurationMs(params.gameMode),
  };
}

export function verifyRunToken(
  rawToken: unknown,
  expectedUserId: number
):
  | { ok: true; payload: RunTokenPayload; elapsedMs: number }
  | { ok: false; error: string; code: ApiErrorCode } {
  if (typeof rawToken !== 'string' || rawToken.length < 24 || rawToken.length > 640) {
    return {
      ok: false,
      error: 'Missing or invalid run token. Start a new run to submit.',
      code: 'RUN_TOKEN_MISSING',
    };
  }
  const parts = rawToken.split('.');
  if (parts.length !== 2) {
    return { ok: false, error: 'Invalid run token format.', code: 'RUN_TOKEN_INVALID' };
  }
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) {
    return { ok: false, error: 'Invalid run token format.', code: 'RUN_TOKEN_INVALID' };
  }

  try {
    const expectedSig = crypto
      .createHmac('sha256', RUN_TOKEN_SECRET)
      .update(payloadB64)
      .digest('base64url');

    const sigBuf = Buffer.from(sigB64, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, error: 'Run token signature check failed.', code: 'RUN_TOKEN_INVALID' };
    }

    const decoded = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as Partial<RunTokenPayload>;

    if (
      typeof decoded.uid !== 'number' ||
      !Number.isInteger(decoded.uid) ||
      typeof decoded.car !== 'string' ||
      typeof decoded.mode !== 'string' ||
      !VALID_GAME_MODES.has(decoded.mode as SoloGameMode) ||
      typeof decoded.mp !== 'boolean' ||
      typeof decoded.iat !== 'number' ||
      !Number.isFinite(decoded.iat) ||
      typeof decoded.nonce !== 'string' ||
      decoded.nonce.length < 16 ||
      decoded.nonce.length > 64
    ) {
      return { ok: false, error: 'Malformed run token payload.', code: 'RUN_TOKEN_INVALID' };
    }

    if (decoded.uid !== expectedUserId) {
      return {
        ok: false,
        error: 'Run token does not belong to this account.',
        code: 'RUN_OWNER_MISMATCH',
      };
    }

    const elapsedMs = Date.now() - decoded.iat;
    if (elapsedMs < MIN_RUN_DURATION_MS) {
      return { ok: false, error: 'Run ended too quickly to record.', code: 'RUN_TOO_SHORT' };
    }
    const maxDurationMs = getMaxRunDurationMs(decoded.mode as SoloGameMode);
    if (elapsedMs > maxDurationMs) {
      return {
        ok: false,
        error: 'Run token expired for this game mode.',
        code: 'RUN_TOKEN_EXPIRED',
      };
    }

    return {
      ok: true,
      payload: decoded as RunTokenPayload,
      elapsedMs,
    };
  } catch {
    return { ok: false, error: 'Invalid run token.', code: 'RUN_TOKEN_INVALID' };
  }
}

export function hashRunMetrics(input: {
  carSpec: string;
  gameMode: SoloGameMode;
  isMultiplayer: boolean;
  score: number;
  distanceKm: number;
  sector: number;
  peakSpeedKmh: number;
  nearMisses: number;
  takedowns: number;
  bossesDefeated: number;
}): string {
  const canonical = JSON.stringify([
    input.carSpec,
    input.gameMode,
    input.isMultiplayer ? 1 : 0,
    Math.floor(input.score),
    Number(input.distanceKm.toFixed(2)),
    Math.floor(input.sector),
    Math.floor(input.peakSpeedKmh),
    Math.floor(input.nearMisses),
    Math.floor(input.takedowns),
    Math.floor(input.bossesDefeated),
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function computeRunPhysicsBounds(params: {
  carSpec: string;
  upgrades: CarUpgrades;
  gameMode: SoloGameMode;
  elapsedMs: number;
  sector: number;
}): {
  elapsedSec: number;
  modeScoreMult: number;
  effectiveSector: number;
  maxElapsedSector: number;
  theoreticalPeak: number;
  maxPlausiblePeakKmh: number;
} {
  const elapsedSec = Math.max(0.05, params.elapsedMs / 1000);
  const upgraded = computeUpgradedSpec(getCarSpec(params.carSpec), params.upgrades);
  const modeSpeedMult = params.gameMode === 'blitz' ? 1.15 : 1.0;
  const modeScoreMult =
    params.gameMode === 'blitz' ? 1.35 : params.gameMode === 'hardcore' ? 1.6 : 1.0;
  const nitroMult = 1.28 * upgraded.nitroThrustBonus;

  // Tightly bound reachable sector by real elapsed time and vehicle max nitro speed.
  const baseNitroPeak = upgraded.maxSpeedKmh * modeSpeedMult * nitroMult;
  const approxMaxDistanceKm =
    (elapsedSec / 3600) * (baseNitroPeak + Math.min(200, elapsedSec * 1.5)) * ARCADE_DISTANCE_SCALE * 1.12;
  const maxElapsedSector = Math.min(
    1000,
    Math.floor(approxMaxDistanceKm / SECTOR_LENGTH_KM) + 1
  );
  const effectiveSector = Math.min(Math.max(1, Math.floor(params.sector)), maxElapsedSector);
  const sectorSpeedBonus = Math.max(0, Math.min(200, effectiveSector - 1)) * 10;
  const theoreticalPeak = (upgraded.maxSpeedKmh * modeSpeedMult + sectorSpeedBonus) * nitroMult;
  const maxPlausiblePeakKmh = Math.min(2000, Math.ceil(theoreticalPeak * 1.12 + 20));

  return {
    elapsedSec,
    modeScoreMult,
    effectiveSector,
    maxElapsedSector,
    theoreticalPeak,
    maxPlausiblePeakKmh,
  };
}

export function computeAuthoritativeMpMaxScore(input: {
  carSpec: string;
  upgrades: CarUpgrades;
  gameMode: SoloGameMode;
  elapsedMs: number;
  distanceKm: number;
  sector: number;
  nearMisses: number;
  takedowns: number;
}): number {
  const { elapsedSec, modeScoreMult, effectiveSector, theoreticalPeak } = computeRunPhysicsBounds({
    carSpec: input.carSpec,
    upgrades: input.upgrades,
    gameMode: input.gameMode,
    elapsedMs: input.elapsedMs,
    sector: input.sector,
  });

  // Bound passive score by both elapsed time and actual distance covered.
  const passiveByTime = elapsedSec * theoreticalPeak * 0.14 * 8.5 * modeScoreMult;
  const distanceHours = Math.max(0, input.distanceKm) / ARCADE_DISTANCE_SCALE;
  const passiveByDistance = distanceHours * 3600 * 0.14 * 8.5 * modeScoreMult + 350;
  const passiveCap = Math.min(passiveByTime, passiveByDistance);
  const sectorBonusCap = ((effectiveSector * (effectiveSector + 1)) / 2) * 1000 * modeScoreMult;
  const eventBonusCap =
    (Math.max(0, input.nearMisses) * 1800 + Math.max(0, input.takedowns) * 4000) * modeScoreMult;
  const earlyPickupGrace = Math.min(1200, elapsedSec * 220) * modeScoreMult;

  return Math.max(0, Math.ceil(passiveCap + sectorBonusCap + eventBonusCap + earlyPickupGrace));
}

export function validateRunMetrics(input: {
  carSpec: string;
  upgrades: CarUpgrades;
  gameMode: SoloGameMode;
  isMultiplayer?: boolean;
  elapsedMs: number;
  score: number;
  distanceKm: number;
  sector: number;
  peakSpeedKmh: number;
  nearMisses: number;
  takedowns: number;
  bossesDefeated: number;
}): { ok: true } | { ok: false; error: string; code: ApiErrorCode } {
  const {
    elapsedSec,
    modeScoreMult,
    effectiveSector,
    maxElapsedSector,
    theoreticalPeak,
    maxPlausiblePeakKmh,
  } = computeRunPhysicsBounds({
    carSpec: input.carSpec,
    upgrades: input.upgrades,
    gameMode: input.gameMode,
    elapsedMs: input.elapsedMs,
    sector: input.sector,
  });

  if (input.elapsedMs > getMaxRunDurationMs(input.gameMode)) {
    return {
      ok: false,
      error: 'Submitted run duration exceeds mode limits.',
      code: 'TELEMETRY_BOUNDS',
    };
  }

  if (input.peakSpeedKmh > maxPlausiblePeakKmh) {
    return {
      ok: false,
      error: 'Submitted peak speed exceeds vehicle limits.',
      code: 'TELEMETRY_BOUNDS',
    };
  }

  const maxPlausibleDistanceKm =
    (elapsedSec / 3600) * theoreticalPeak * ARCADE_DISTANCE_SCALE * 1.15 + 0.15;
  if (input.distanceKm > maxPlausibleDistanceKm) {
    return {
      ok: false,
      error: 'Submitted distance exceeds elapsed time limit.',
      code: 'TELEMETRY_BOUNDS',
    };
  }

  if (input.sector > maxElapsedSector + 1) {
    return {
      ok: false,
      error: 'Submitted sector exceeds elapsed time limit.',
      code: 'TELEMETRY_BOUNDS',
    };
  }

  const maxPlausibleSector = Math.floor(input.distanceKm / SECTOR_LENGTH_KM) + 1;
  if (input.sector > maxPlausibleSector + 1) {
    return {
      ok: false,
      error: 'Submitted sector exceeds distance covered.',
      code: 'TELEMETRY_BOUNDS',
    };
  }

  // Bosses spawn on even solo sectors only (sector 2, 4, 6...).
  const maxBossesBySector = input.isMultiplayer ? 0 : Math.floor(effectiveSector / 2);
  if (input.bossesDefeated > maxBossesBySector) {
    return {
      ok: false,
      error: 'Submitted boss count exceeds reachable sectors.',
      code: 'TELEMETRY_BOUNDS',
    };
  }

  // Smoothly scale counters with real elapsed time (no large flat bonus at t=0).
  const maxNearMisses = Math.ceil(elapsedSec * 4.5 + 2);
  const maxTakedowns = Math.ceil(elapsedSec * 0.65 + 1);
  if (input.nearMisses > maxNearMisses || input.takedowns > maxTakedowns) {
    return {
      ok: false,
      error: 'Submitted run counters exceed elapsed time limits.',
      code: 'TELEMETRY_BOUNDS',
    };
  }

  // Use clamped effectiveSector instead of raw client sector to prevent quadratic inflation.
  const passiveCap = elapsedSec * theoreticalPeak * 0.14 * 8.5 * modeScoreMult;
  const sectorBonusCap = ((effectiveSector * (effectiveSector + 1)) / 2) * 1000 * modeScoreMult;
  const eventBonusCap =
    (input.nearMisses * 1800 + input.takedowns * 4000 + input.bossesDefeated * 18400) *
    modeScoreMult;
  const maxPlausibleScore = Math.ceil(passiveCap + sectorBonusCap + eventBonusCap + 5_000);

  if (input.score > maxPlausibleScore) {
    return {
      ok: false,
      error: 'Submitted score exceeds realistic bounds for this run.',
      code: 'TELEMETRY_BOUNDS',
    };
  }

  return { ok: true };
}

export function validateGhostReplayConsistency(input: {
  ghostSamples: GhostSample[];
  carSpec: string;
  upgrades: CarUpgrades;
  gameMode: SoloGameMode;
  elapsedMs: number;
  distanceKm: number;
  sector: number;
}): { ok: true } | { ok: false; error: string; code: ApiErrorCode } {
  const samples = input.ghostSamples;
  if (!Array.isArray(samples) || samples.length === 0) {
    return { ok: true };
  }
  if (samples.length > MAX_GHOST_SAMPLES) {
    return {
      ok: false,
      error: 'Ghost replay exceeds maximum sample count.',
      code: 'GHOST_INVALID',
    };
  }

  const { maxPlausiblePeakKmh } = computeRunPhysicsBounds({
    carSpec: input.carSpec,
    upgrades: input.upgrades,
    gameMode: input.gameMode,
    elapsedMs: input.elapsedMs,
    sector: input.sector,
  });

  const maxAllowedTimeSec = Math.max(0, input.elapsedMs / 1000) + GHOST_TIME_BUFFER_SEC;
  const maxKmPerSec = (maxPlausiblePeakKmh * ARCADE_DISTANCE_SCALE) / 3600;
  let prevT = -1;
  let prevD = -1;
  let anchorT = 0;
  let anchorD = 0;

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    if (!sample || typeof sample !== 'object') {
      return { ok: false, error: 'Malformed ghost replay sample.', code: 'GHOST_INVALID' };
    }
    const { t, d, x } = sample;
    if (!Number.isFinite(t) || !Number.isFinite(d) || !Number.isFinite(x)) {
      return { ok: false, error: 'Ghost replay contains non-finite telemetry.', code: 'GHOST_INVALID' };
    }
    if (t < 0 || t > maxAllowedTimeSec) {
      return { ok: false, error: 'Ghost replay timestamp exceeds run duration.', code: 'GHOST_INVALID' };
    }
    if (d < 0) {
      return { ok: false, error: 'Ghost replay distance cannot be negative.', code: 'GHOST_INVALID' };
    }
    if (x < -1.0 || x > 1.0) {
      return { ok: false, error: 'Ghost replay lateral position is out of bounds.', code: 'GHOST_INVALID' };
    }

    if (i === 0) {
      const initialAllowedKm = (t + 0.5) * maxKmPerSec + 0.1;
      if (d > initialAllowedKm) {
        return { ok: false, error: 'Ghost replay starts at an implausible distance.', code: 'GHOST_INVALID' };
      }
      anchorT = t;
      anchorD = d;
    } else {
      if (t < prevT) {
        return { ok: false, error: 'Ghost replay timestamps must be non-decreasing.', code: 'GHOST_INVALID' };
      }
      if (d < prevD) {
        return { ok: false, error: 'Ghost replay distances must be non-decreasing.', code: 'GHOST_INVALID' };
      }

      // Enforce per-step kinematic bound regardless of how small deltaT is.
      const deltaT = t - prevT;
      const deltaD = d - prevD;
      const maxStepKm = deltaT * maxKmPerSec + GHOST_STEP_ROUNDING_TOLERANCE_KM;
      if (deltaD > maxStepKm) {
        return { ok: false, error: 'Ghost replay segment speed exceeds vehicle limits.', code: 'GHOST_INVALID' };
      }

      // Also verify cumulative window velocity so repeated micro-steps cannot stack.
      const windowT = t - anchorT;
      if (windowT >= 0.25) {
        const windowD = d - anchorD;
        const impliedWindowKmh = (windowD * 3600) / (windowT * ARCADE_DISTANCE_SCALE);
        if (impliedWindowKmh > maxPlausiblePeakKmh * 1.08 + 15) {
          return { ok: false, error: 'Ghost replay sustained speed exceeds vehicle limits.', code: 'GHOST_INVALID' };
        }
        anchorT = t;
        anchorD = d;
      }
    }

    prevT = t;
    prevD = d;
  }

  const lastSample = samples[samples.length - 1];
  if (Math.abs(lastSample.d - input.distanceKm) > GHOST_FINAL_DISTANCE_TOLERANCE_KM) {
    return {
      ok: false,
      error: 'Ghost replay distance does not match submitted run distance.',
      code: 'GHOST_INVALID',
    };
  }

  return { ok: true };
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

async function resolveRequestAuth(req: AuthenticatedRequest): Promise<void> {
  // Explicit Authorization header takes precedence; do not fall back to cookies when present.
  const bearer = extractBearerToken(req);
  if (bearer) {
    const signedUser = await verifyAuthTokenWithRevocation(bearer);
    if (signedUser) {
      req.user = signedUser;
      req.authSource = 'bearer';
      return;
    }
    const session = await verifySessionId(bearer);
    if (session) {
      req.user = session.user;
      req.dbUser = session.dbUser;
      req.sessionIdHash = session.idHash;
      req.authSource = 'bearer';
      return;
    }
    return;
  }

  const cookieSession = extractSessionCookie(req);
  if (cookieSession) {
    const session = await verifySessionId(cookieSession);
    if (session) {
      req.user = session.user;
      req.dbUser = session.dbUser;
      req.sessionIdHash = session.idHash;
      req.authSource = 'cookie';
    }
  }
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    await resolveRequestAuth(req);
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.', code: 'AUTH_REQUIRED' });
      return;
    }
    next();
  } catch (err) {
    console.error('Auth verification error:', err);
    res.status(500).json({ error: 'Unable to verify session right now.', code: 'SERVER_ERROR' });
  }
}

export async function optionalAuth(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    await resolveRequestAuth(req);
  } catch (err) {
    console.warn('Optional auth check failed:', err);
  }
  next();
}
