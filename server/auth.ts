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
import { type CarUpgrades, type SoloGameMode, computeUpgradedSpec } from '../src/game/progression.ts';
import { getCarSpec } from '../src/game/vehicles.ts';

function resolveSessionSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  if (configured && configured.length > 0) {
    if (process.env.NODE_ENV === 'production' && configured.length < 32) {
      console.error(
        'CRITICAL: SESSION_SECRET is shorter than 32 characters in production. Use a long random string.'
      );
    }
    return configured;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'CRITICAL: SESSION_SECRET environment variable must be set in production so tokens survive restarts.'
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
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_ALLOWED_ORIGIN = 'https://usaydzwebgame.netlify.app';
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

const TOKEN_VERSION_CACHE_TTL_MS = 15_000;
const TOKEN_VERSION_CACHE_MAX_ENTRIES = 1_000;

export const MIN_RUN_DURATION_MS = 1_500;
export const MAX_RUN_DURATION_MS = 4 * 60 * 60 * 1000;
const SECTOR_LENGTH_KM = 1.15;
const ARCADE_DISTANCE_SCALE = 2.1;

const SCRYPT_KEY_LEN = 64;
const SCRYPT_OPTIONS: crypto.ScryptOptions = {
  N: 16384,
  r: 8,
  p: 1,
};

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

export interface RunTokenPayload {
  uid: number;
  car: string;
  mode: SoloGameMode;
  mp: boolean;
  room?: string;
  iat: number;
  nonce: string;
}

function scryptAsync(password: string, salt: string, keyLen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keyLen, SCRYPT_OPTIONS, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey as Buffer);
    });
  });
}

function normalizeOrigin(raw: string): string | null {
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
  const list = raw ? raw.split(',') : [DEFAULT_ALLOWED_ORIGIN];
  const origins = new Set<string>();
  for (const item of list) {
    const normalized = normalizeOrigin(item);
    if (normalized) {
      origins.add(normalized);
    }
  }
  const appUrl = process.env.APP_URL?.trim();
  if (appUrl) {
    const normalizedAppUrl = normalizeOrigin(appUrl);
    if (
      normalizedAppUrl &&
      (process.env.NODE_ENV !== 'production' || normalizedAppUrl.startsWith('https://'))
    ) {
      origins.add(normalizedAppUrl);
    }
  }
  return origins;
}

export function isOriginAllowed(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  allowedOrigins: Set<string>
): boolean {
  const isDev = process.env.NODE_ENV !== 'production';
  if (typeof originHeader !== 'string' || originHeader.trim().length === 0) {
    return false;
  }

  const normalizedOrigin = normalizeOrigin(originHeader);
  if (!normalizedOrigin) {
    return false;
  }

  if (allowedOrigins.has(normalizedOrigin)) {
    return true;
  }
  if (isDev && LOCALHOST_ORIGIN_RE.test(normalizedOrigin)) {
    return true;
  }

  // Only compare against the direct Host header; never trust spoofable X-Forwarded-Host.
  const rawHost = typeof hostHeader === 'string' ? hostHeader.trim() : '';
  if (rawHost && !rawHost.includes(',') && !/\s/.test(rawHost)) {
    try {
      const parsed = new URL(normalizedOrigin);
      if (parsed.host.toLowerCase() === rawHost.toLowerCase()) {
        return true;
      }
    } catch {
      return false;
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

export function validatePassword(
  raw: unknown
): { ok: true; password: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Password is required.' };
  }
  if (raw.length < 6 || raw.length > 72) {
    return { ok: false, error: 'Password must be between 6 and 72 characters.' };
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
  } catch {
    return false;
  }
}

export function generateSessionId(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashSessionId(rawId: string): string {
  return crypto.createHash('sha256').update(rawId).digest('hex');
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!key) continue;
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
  const cookies = parseCookies(rawHeader);
  const val = cookies[SESSION_COOKIE_NAME];
  return val && val.length >= 16 && val.length <= 256 ? val : null;
}

function getRequestProto(req: Request): string {
  const forwarded = req.headers['x-forwarded-proto'];
  if (typeof forwarded === 'string' && forwarded.trim().length > 0) {
    return forwarded.split(',')[0].trim().toLowerCase();
  }
  return req.secure ? 'https' : 'http';
}

function shouldUseSecureCookie(req: Request): boolean {
  if (process.env.NODE_ENV === 'production') return true;
  if (getRequestProto(req) === 'https') return true;
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin.startsWith('https://')) return true;
  return false;
}

function buildCookieAttributes(req: Request, maxAgeSeconds: number): string {
  const secure = shouldUseSecureCookie(req);
  if (secure) {
    return `Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=None; Partitioned`;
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
    return isOriginAllowed(originHeader, req.headers.host, allowedOrigins);
  }

  // When Origin is omitted on cookie-authenticated mutations, require a custom header.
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

async function getCurrentTokenVersion(userId: number): Promise<number | null> {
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
): { id: number; username: string; tokenVersion: number } | null {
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
  isMultiplayer?: boolean;
  roomCode?: string;
}): { runToken: string; startedAt: number; nonce: string; expiresAt: number } {
  const startedAt = Date.now();
  const nonce = crypto.randomBytes(16).toString('base64url');
  const isMp = Boolean(params.isMultiplayer);
  const cleanRoom =
    isMp && typeof params.roomCode === 'string' && /^[A-Z0-9]{4,10}$/i.test(params.roomCode.trim())
      ? params.roomCode.trim().toUpperCase()
      : undefined;
  const payload: RunTokenPayload = {
    uid: params.userId,
    car: params.carSpec,
    mode: params.gameMode,
    mp: isMp,
    ...(cleanRoom ? { room: cleanRoom } : {}),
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
    expiresAt: startedAt + MAX_RUN_DURATION_MS,
  };
}

export function verifyRunToken(
  rawToken: unknown,
  expectedUserId: number
): { ok: true; payload: RunTokenPayload; elapsedMs: number } | { ok: false; error: string } {
  if (typeof rawToken !== 'string' || rawToken.length < 24 || rawToken.length > 512) {
    return { ok: false, error: 'Missing or invalid run token. Start a new run to submit.' };
  }
  const parts = rawToken.split('.');
  if (parts.length !== 2) {
    return { ok: false, error: 'Invalid run token format.' };
  }
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) {
    return { ok: false, error: 'Invalid run token format.' };
  }

  try {
    const expectedSig = crypto
      .createHmac('sha256', RUN_TOKEN_SECRET)
      .update(payloadB64)
      .digest('base64url');

    const sigBuf = Buffer.from(sigB64, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { ok: false, error: 'Run token signature check failed.' };
    }

    const decoded = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as Partial<RunTokenPayload>;

    if (
      typeof decoded.uid !== 'number' ||
      !Number.isInteger(decoded.uid) ||
      typeof decoded.car !== 'string' ||
      typeof decoded.mode !== 'string' ||
      typeof decoded.mp !== 'boolean' ||
      typeof decoded.iat !== 'number' ||
      !Number.isFinite(decoded.iat) ||
      typeof decoded.nonce !== 'string' ||
      decoded.nonce.length < 16 ||
      decoded.nonce.length > 64
    ) {
      return { ok: false, error: 'Malformed run token payload.' };
    }

    if (decoded.uid !== expectedUserId) {
      return { ok: false, error: 'Run token does not belong to this account.' };
    }

    const elapsedMs = Date.now() - decoded.iat;
    if (elapsedMs < MIN_RUN_DURATION_MS) {
      return { ok: false, error: 'Run ended too quickly to record.' };
    }
    if (elapsedMs > MAX_RUN_DURATION_MS) {
      return { ok: false, error: 'Run token expired.' };
    }

    return {
      ok: true,
      payload: decoded as RunTokenPayload,
      elapsedMs,
    };
  } catch {
    return { ok: false, error: 'Invalid run token.' };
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
}): { ok: true } | { ok: false; error: string } {
  const elapsedSec = Math.max(1.5, input.elapsedMs / 1000);
  const upgraded = computeUpgradedSpec(getCarSpec(input.carSpec), input.upgrades);
  const modeSpeedMult = input.gameMode === 'blitz' ? 1.15 : 1.0;
  const modeScoreMult =
    input.gameMode === 'blitz' ? 1.35 : input.gameMode === 'hardcore' ? 1.6 : 1.0;
  const nitroMult = 1.28 * upgraded.nitroThrustBonus;

  // Derive an upper bound for reachable sector from elapsed time without trusting submitted sector.
  const baseNitroPeak = upgraded.maxSpeedKmh * modeSpeedMult * nitroMult;
  const maxElapsedSector = Math.min(
    1000,
    Math.ceil(((elapsedSec / 3600) * (baseNitroPeak + 200) * ARCADE_DISTANCE_SCALE * 1.35) / SECTOR_LENGTH_KM) + 3
  );
  const effectiveSector = Math.min(input.sector, maxElapsedSector);
  const sectorSpeedBonus = Math.max(0, Math.min(200, effectiveSector - 1)) * 10;
  const theoreticalPeak = (upgraded.maxSpeedKmh * modeSpeedMult + sectorSpeedBonus) * nitroMult;

  const maxPlausiblePeakKmh = Math.min(2000, Math.ceil(theoreticalPeak * 1.18 + 30));
  if (input.peakSpeedKmh > maxPlausiblePeakKmh) {
    return { ok: false, error: 'Submitted peak speed exceeds vehicle limits.' };
  }

  const maxPlausibleDistanceKm =
    (elapsedSec / 3600) * theoreticalPeak * ARCADE_DISTANCE_SCALE * 1.25 + 0.5;
  if (input.distanceKm > maxPlausibleDistanceKm) {
    return { ok: false, error: 'Submitted distance exceeds elapsed time limit.' };
  }

  const maxPlausibleSector = Math.floor(input.distanceKm / SECTOR_LENGTH_KM) + 2;
  if (input.sector > maxPlausibleSector) {
    return { ok: false, error: 'Submitted sector exceeds distance covered.' };
  }

  // Bosses only spawn on even sectors in solo mode and never spawn in multiplayer.
  const maxBossesBySector = input.isMultiplayer ? 0 : Math.floor(effectiveSector / 2);
  if (input.bossesDefeated > maxBossesBySector) {
    return { ok: false, error: 'Submitted boss count exceeds reachable sectors.' };
  }

  const maxNearMisses = Math.ceil(elapsedSec * 6 + 15);
  const maxTakedowns = Math.ceil(elapsedSec * 1.5 + 8);
  if (input.nearMisses > maxNearMisses || input.takedowns > maxTakedowns) {
    return { ok: false, error: 'Submitted run counters exceed elapsed time limits.' };
  }

  const passiveCap = elapsedSec * theoreticalPeak * 0.14 * 10 * modeScoreMult;
  const sectorBonusCap = ((input.sector * (input.sector + 1)) / 2) * 1000 * modeScoreMult;
  const eventBonusCap =
    (input.nearMisses * 2000 + input.takedowns * 4000 + input.bossesDefeated * 12000) *
    modeScoreMult;
  const maxPlausibleScore = Math.ceil(passiveCap + sectorBonusCap + eventBonusCap + 20_000);

  if (input.score > maxPlausibleScore) {
    return { ok: false, error: 'Submitted score exceeds realistic bounds for this run.' };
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
  // If an explicit Authorization header is supplied, evaluate it strictly without silently falling back to a cookie.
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
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    next();
  } catch (err) {
    console.error('Auth verification error:', err);
    res.status(500).json({ error: 'Unable to verify session right now.' });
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