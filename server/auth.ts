import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import {
  type DbUser,
  createSessionRecord,
  deleteSessionByHash,
  findValidSessionWithUser,
  pruneExpiredSessions,
  touchSessionRecord,
} from './db.ts';

const SESSION_SECRET =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.trim().length > 0
    ? process.env.SESSION_SECRET.trim()
    : crypto.randomBytes(32).toString('hex');

export const SESSION_COOKIE_NAME = 'redline_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_RENEW_THRESHOLD_MS = 24 * 60 * 60 * 1000;
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

export interface AuthUser {
  id: number;
  username: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
  dbUser?: DbUser;
  sessionIdHash?: string;
  authSource?: 'cookie' | 'bearer';
}

export function validateUsername(raw: unknown): { ok: true; username: string } | { ok: false; error: string } {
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

export function validatePassword(raw: unknown): { ok: true; password: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Password is required.' };
  }
  if (raw.length < 6 || raw.length > 72) {
    return { ok: false, error: 'Password must be between 6 and 72 characters.' };
  }
  return { ok: true, password: raw };
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, hexKey] = parts;
  if (!salt || !hexKey) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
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

export function extractSessionCookie(req: { headers: { cookie?: string | string[] } }): string | null {
  const rawHeader = Array.isArray(req.headers.cookie) ? req.headers.cookie.join('; ') : req.headers.cookie;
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

  // Periodically prune expired rows without adding overhead to every login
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

  // Sliding expiration: refresh at most once per 24h while active
  if (now - found.lastSeenAt >= SESSION_RENEW_THRESHOLD_MS) {
    const nextExpiry = now + SESSION_TTL_MS;
    void touchSessionRecord(idHash, now, nextExpiry).catch(() => {});
  }

  return {
    user: { id: found.user.id, username: found.user.username },
    dbUser: found.user,
    idHash,
  };
}

export async function revokeSessionId(rawId: string | null | undefined): Promise<void> {
  if (!rawId || typeof rawId !== 'string' || rawId.length < 16) return;
  await deleteSessionByHash(hashSessionId(rawId));
}

export function verifyCookieCsrf(req: Request, allowedOrigins: Set<string>): boolean {
  const isDev = process.env.NODE_ENV !== 'production';
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
    const normalizedOrigin = originHeader.trim().replace(/\/$/, '');
    if (allowedOrigins.has(normalizedOrigin)) return true;
    if (isDev && LOCALHOST_ORIGIN_RE.test(normalizedOrigin)) return true;

    const forwardedHost = req.headers['x-forwarded-host'];
    const rawHost =
      typeof forwardedHost === 'string' && forwardedHost.trim().length > 0
        ? forwardedHost.split(',')[0].trim()
        : req.headers.host || '';
    if (rawHost) {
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

  // When Origin is omitted on cookie-authenticated mutations, require a custom header
  const xrw = req.headers['x-requested-with'];
  return typeof xrw === 'string' && xrw.trim().length > 0;
}

interface TokenPayload {
  uid: number;
  usr: string;
  exp: number;
}

export function signAuthToken(user: AuthUser): string {
  const payload: TokenPayload = {
    uid: user.id,
    usr: user.username,
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifyAuthToken(token: string | undefined | null): AuthUser | null {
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

    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as TokenPayload;
    if (
      typeof decoded.uid !== 'number' ||
      typeof decoded.usr !== 'string' ||
      typeof decoded.exp !== 'number' ||
      decoded.exp < Date.now()
    ) {
      return null;
    }

    return { id: decoded.uid, username: decoded.usr };
  } catch {
    return null;
  }
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

async function resolveRequestAuth(req: AuthenticatedRequest): Promise<void> {
  // Check HMAC-signed Bearer token first (zero DB reads while active session is open in browser)
  const bearer = extractBearerToken(req);
  if (bearer) {
    const signedUser = verifyAuthToken(bearer);
    if (signedUser) {
      req.user = signedUser;
      req.authSource = 'bearer';
      return;
    }
  }

  // Persistent HttpOnly session cookie (used on reload restore and cookie-only clients)
  const cookieSession = extractSessionCookie(req);
  if (cookieSession) {
    const session = await verifySessionId(cookieSession);
    if (session) {
      req.user = session.user;
      req.dbUser = session.dbUser;
      req.sessionIdHash = session.idHash;
      req.authSource = 'cookie';
      return;
    }
  }

  if (bearer) {
    const session = await verifySessionId(bearer);
    if (session) {
      req.user = session.user;
      req.dbUser = session.dbUser;
      req.sessionIdHash = session.idHash;
      req.authSource = 'bearer';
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
